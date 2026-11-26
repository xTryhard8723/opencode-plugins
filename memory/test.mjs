// Self-contained tests. Run with `bun test.mjs` (the runtime OpenCode 2 uses) or `node test.mjs` (Node 22.5+).
// No dependencies, no network. Uses a temporary directory and a fake OpenCode 2 plugin context.
import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { writeFileSync } from "node:fs"
import plugin, { createStore, buildContext, extractExplicit, classify, jaccard, resolveProject, opencodeConfigDir, promptTerms, looksDurable, lastUserText, pluginEnabled, resetPluginToggleCache } from "./memory.js"

const runtime = typeof globalThis.Bun !== "undefined" ? `bun ${Bun.version}` : `node ${process.version}`
let passed = 0
const test = async (name, fn) => {
  try {
    await fn()
    passed++
    console.log(`ok   ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}\n`, error)
    process.exitCode = 1
  }
}

const tmp = await mkdtemp(path.join(os.tmpdir(), "oc-mem-"))
const dir = path.join(tmp, "config", "opencode", "memory") // does not exist yet
const projectA = path.join(tmp, "project-a")
const projectB = path.join(tmp, "project-b")

function fakeContext(projectDir) {
  const tools = new Map()
  const hooks = {}
  const ctx = {
    options: { dir },
    location: { directory: path.join(projectDir, "sub"), project: { id: "p", directory: projectDir, canonical: projectDir } },
    tool: {
      transform: async (cb) => {
        cb({ add: (t) => tools.set(t.name, t), list: () => [], get: () => undefined, namespace() {}, update() {}, remove() {} })
        return { dispose: async () => {} }
      },
    },
    session: {
      hook: async (name, cb) => {
        hooks[name] = cb
        return { dispose: async () => {} }
      },
    },
  }
  return { ctx, tools, hooks }
}
const contextOf = async (hooks) => {
  const event = { sessionID: "s1", agent: "build", model: { providerID: "x", id: "y" }, system: [], messages: [], options: {}, tools: {} }
  await hooks.context(event)
  return event.system
}
const call = (tools, name, input) => tools.get(name).execute(input, { sessionID: "s1", signal: new AbortController().signal })
const idOf = (r) => /memory (\w{8})/.exec(r.content)[1]

const A = fakeContext(projectA)
let cleanupA

await test(`[${runtime}] default export is an OpenCode 2 plugin { id, setup } that registers tools and hooks`, async () => {
  assert.equal(plugin.id, "simple-memory")
  cleanupA = await plugin.setup(A.ctx)
  assert.deepEqual([...A.tools.keys()].sort(), ["memory_add", "memory_forget", "memory_get", "memory_list", "memory_search", "memory_update"])
  for (const t of A.tools.values()) {
    assert.equal(t.input.type, "object")
    assert.equal(t.options.codemode, false)
  }
  assert.equal(typeof A.hooks.context, "function")
  assert.equal(typeof A.hooks.prompt, "function")
  assert.equal(typeof cleanupA, "function")
})

await test("silent and creates no files while memory is unused", async () => {
  assert.deepEqual(await contextOf(A.hooks), [])
  assert.match((await call(A.tools, "memory_list", {})).content, /No memories/)
  assert.match((await call(A.tools, "memory_search", { query: "x" })).content, /No memories match/)
  await assert.rejects(stat(dir))
})

let pref, decision
await test("memory_add: preference goes global, decision goes to the project (true-mem scoping)", async () => {
  pref = idOf(await call(A.tools, "memory_add", { content: "Patrick prefers answers in Czech." }))
  decision = idOf(await call(A.tools, "memory_add", { content: "We decided to use SQLite via bun:sqlite for storage." }))
  const p = (await call(A.tools, "memory_get", { id: pref })).content
  const d = (await call(A.tools, "memory_get", { id: decision })).content
  assert.match(p, /scope: global/)
  assert.match(p, /classification: preference/)
  assert.match(d, /scope: project/)
  assert.match(d, /classification: decision/)
  await stat(path.join(dir, "memory.db"))
})

await test("reconsolidation: duplicate is reinforced, a restated fact replaces the old wording", async () => {
  const dup = await call(A.tools, "memory_add", { content: "Patrick prefers answers in Czech" })
  assert.match(dup.content, /Already remembered/)
  assert.equal(idOf(dup), pref)
  assert.match((await call(A.tools, "memory_get", { id: pref })).content, /times saved: 2/)
  const upd = await call(A.tools, "memory_add", { content: "Patrick prefers answers in Czech language." })
  assert.ok(/Already remembered|Updated existing/.test(upd.content))
  assert.match((await call(A.tools, "memory_list", { scope: "global" })).content, /1 memories/)
})

await test("explicit capture from the user prompt hook (Czech and English), questions ignored", async () => {
  await A.hooks.prompt({ prompt: { text: "Zapamatuj si, že nikdy nemám rád tabulátory v YAML." }, metadata: {}, delivery: "steer" })
  await A.hooks.prompt({ prompt: { text: "Remember that in this project we deploy with `make release`." }, metadata: {}, delivery: "steer" })
  await A.hooks.prompt({ prompt: { text: "Do you remember that bug from yesterday?" }, metadata: {}, delivery: "steer" })
  await A.hooks.prompt({ prompt: { text: "Fix the failing test please." }, metadata: {}, delivery: "steer" })
  const list = (await call(A.tools, "memory_list", {})).content
  assert.match(list, /4 memories/)
  assert.match(list, /tabulátory/)
  assert.match(list, /project\/procedural.*make release/)
  assert.doesNotMatch(list, /bug from yesterday|failing test/)
})

await test("search: FTS5 with prefix and diacritics-insensitive matching", async () => {
  assert.match((await call(A.tools, "memory_search", { query: "sqlite storage" })).content, new RegExp(decision))
  assert.match((await call(A.tools, "memory_search", { query: "tabulatory" })).content, /YAML/)
  assert.match((await call(A.tools, "memory_search", { query: "depl" })).content, /make release/)
  assert.match((await call(A.tools, "memory_search", { query: "czech zzzz" })).content, /Czech/) // OR fallback
})

await test("context hook injects tiers (constraint first) with project and global sections", async () => {
  const system = await contextOf(A.hooks)
  assert.equal(system.length, 1)
  assert.equal(system[0].type, "text")
  const text = system[0].text
  assert.match(text, /^<persistent_memory/)
  assert.match(text, /## Project memory/)
  assert.match(text, /## Global memory/)
  assert.ok(text.indexOf("[constraint]") < text.indexOf("[preference]"))
  assert.match(text, /Never save chatter/)
  assert.equal((await contextOf(A.hooks))[0].text, text) // deterministic, prompt-cache friendly
})

await test("project isolation: another project sees global memories but not project A's", async () => {
  const Bctx = fakeContext(projectB)
  await plugin.setup(Bctx.ctx)
  const text = (await contextOf(Bctx.hooks))[0].text
  assert.match(text, /Czech/)
  assert.doesNotMatch(text, /make release|SQLite via bun/)
  assert.match((await call(Bctx.tools, "memory_get", { id: decision })).content, /No memory/)
  assert.match((await call(Bctx.tools, "memory_forget", { id: decision })).content, /No memory/)
})

await test("memory_update and memory_forget", async () => {
  const r = await call(A.tools, "memory_update", { id: decision, content: "We decided to use SQLite (bun:sqlite) with FTS5.", importance: 5, tags: ["DB", "storage"] })
  assert.match(r.content, /importance: 5/)
  assert.match(r.content, /tags: db, storage/)
  assert.match((await call(A.tools, "memory_search", { query: "fts5" })).content, new RegExp(decision))
  assert.match((await call(A.tools, "memory_forget", { id: decision })).content, /Forgot/)
  assert.match((await call(A.tools, "memory_search", { query: "fts5" })).content, /No memories match/)
})

await test("read-only MEMORY.md mirror is written next to the database", async () => {
  const md = await readFile(path.join(dir, "MEMORY.md"), "utf8")
  assert.match(md, /^# OpenCode memory \(read-only mirror\)/)
  assert.match(md, /## Global/)
  assert.match(md, /Czech/)
  assert.doesNotMatch(md, /FTS5/) // forgotten entry is gone
})

await test("guards: secrets refused, empty refused, bad scope refused", async () => {
  await assert.rejects(call(A.tools, "memory_add", { content: "my key is sk-abcdefghijklmnopqrstuvwxyz123456" }), /secret/)
  await assert.rejects(call(A.tools, "memory_add", { content: "   " }), /non-empty/)
  await assert.rejects(call(A.tools, "memory_add", { content: "x y z", scope: "galaxy" }), /Unknown scope/)
  const noProject = createStore({ dir })
  await assert.rejects(noProject.add({ content: "Fact about nothing", scope: "project" }), /unavailable/)
  noProject.close()
})

await test("budget: injection is capped and reports omitted memories", async () => {
  const store = createStore({ dir: path.join(tmp, "budget"), project: projectA })
  for (let i = 0; i < 60; i++) await store.add({ content: `Unique fact number ${i} ${"lorem ipsum ".repeat(i % 7)}${"q".repeat(i)}`, classification: "semantic" })
  const text = await buildContext(store, { maxChars: 1500, maxMemories: 30 })
  assert.ok(text.length < 2400, `length ${text.length}`)
  assert.match(text, /lower-priority memories not shown/)
  store.close()
})

await test("heuristics and paths", async () => {
  assert.equal(classify("Never commit directly to main"), "constraint")
  assert.equal(classify("Nikdy necommituj přímo do main"), "constraint")
  assert.equal(classify("We decided to go with Postgres"), "decision")
  assert.equal(extractExplicit("Can you remember that for me?"), undefined)
  assert.equal(extractExplicit("```\nremember that x is y\n```"), undefined)
  assert.equal(extractExplicit("Nezapomeň: v tomto projektu nikdy nepushuj na main.").scope, "project")
  assert.ok(jaccard("a b c d", "a b c d") === 1 && jaccard("alpha beta", "gamma delta") === 0)
  assert.equal(resolveProject({ directory: os.homedir(), project: { directory: path.parse(process.cwd()).root } }, os.homedir()), undefined)
  assert.equal(opencodeConfigDir({}), path.join(os.homedir(), ".config", "opencode"))
  assert.equal(path.win32.join("C:\\Users\\patrick", ".config", "opencode", "memory", "memory.db"), "C:\\Users\\patrick\\.config\\opencode\\memory\\memory.db")
})

await test("automatic recall: memories matching the latest prompt are injected even when they miss the always-on cut", async () => {
  const store = createStore({ dir: path.join(tmp, "recall"), project: projectB, mirror: false })
  const facts = ["Indent C# with tabs", "Use the dark theme for screenshots", "Commit messages in English", "pnpm is the package manager", "Prettier formats TypeScript", "xunit for new test projects", "Serilog writes structured logs", "Dapper for read queries", "EF Core migrations live in Data", "Polly handles HTTP retries", "Redis caches session tokens", "RabbitMQ carries invoice events", "Hangfire schedules nightly exports", "Docker compose runs local SQL Server", "Terraform owns cloud resources", "Release notes go to CHANGELOG.md", "PowerShell 7 for build scripts", "Feature flags via LaunchDarkly", "Semantic versioning for NuGet packages", "Nightly builds publish to the staging feed"]
  for (const t of facts) await store.add({ content: t, classification: "preference", importance: 5, scope: "global" })
  await store.add({ content: "FileExplorer tree refresh runs on a BackgroundWorker; marshal UI updates with Invoke", classification: "learning", importance: 1, scope: "global" })
  const plain = await buildContext(store, { maxMemories: 10 })
  assert.doesNotMatch(plain, /BackgroundWorker/)
  const recalled = await buildContext(store, { maxMemories: 10, prompt: "najdi bug ve FileExplorer, refresh stromu nefunguje" })
  assert.match(recalled, /Recalled for this request[\s\S]*BackgroundWorker/)
  assert.ok(recalled.length - plain.length < 900, "recall stays compact")
  const off = await buildContext(store, { maxMemories: 10, prompt: "FileExplorer refresh", recall: false })
  assert.doesNotMatch(off, /BackgroundWorker/)
  store.close()
})

await test("prompt helpers: terms, durable-decision nudge, last user text", async () => {
  assert.deepEqual(promptTerms("Please fix the FileExplorer refresh bug in the app"), ["fileexplorer", "refresh"])
  assert.equal(looksDurable("From now on we always use tabs in C# files"), true)
  assert.equal(looksDurable("Odteď vždy piš commity česky"), true)
  assert.equal(looksDurable("Remember that we use tabs"), false) // explicit capture handles it
  assert.equal(looksDurable("fix the login bug"), false)
  assert.equal(lastUserText([{ role: "user", content: [{ type: "text", text: "a" }] }, { role: "assistant", content: "b" }, { role: "user", content: [{ type: "text", text: "hello" }] }]), "hello")
  const store = createStore({ dir: path.join(tmp, "nudge"), project: projectB, mirror: false })
  const nudge = await buildContext(store, { prompt: "From now on we never push to main directly" })
  assert.match(nudge, /lasting rule or decision/)
  assert.equal(await buildContext(store, { prompt: "fix the bug" }), "")
  store.close()
})

await test("plugin manager soft toggle: disabled = no context, tools hidden and refusing; re-enabled instantly", async () => {
  const stateFile = path.join(tmp, "plugins-state.json")
  process.env.OPENCODE_PLUGINS_STATE = stateFile
  resetPluginToggleCache()
  try {
    const T = fakeContext(projectA)
    await plugin.setup(T.ctx)
    assert.equal(pluginEnabled("simple-memory"), true)
    writeFileSync(stateFile, JSON.stringify({ version: 1, disabled: ["simple-memory"] }))
    const event = { sessionID: "s1", system: [], messages: [], tools: { memory_add: {}, memory_list: {}, read: {} } }
    await T.hooks.context(event)
    assert.equal(event.system.length, 0)
    assert.deepEqual(Object.keys(event.tools), ["read"])
    assert.match((await call(T.tools, "memory_list", {})).content, /disabled in the plugin manager/)
    writeFileSync(stateFile, JSON.stringify({ version: 1, disabled: [] }))
    assert.doesNotMatch((await call(T.tools, "memory_list", {})).content, /disabled/)
  } finally {
    delete process.env.OPENCODE_PLUGINS_STATE
    resetPluginToggleCache()
  }
})

await test("persistence across a fresh plugin instance (new session / restart)", async () => {
  await cleanupA()
  const again = fakeContext(projectA)
  await plugin.setup(again.ctx)
  const text = (await contextOf(again.hooks))[0].text
  assert.match(text, /Czech/)
  assert.match(text, /make release/)
})

await rm(tmp, { recursive: true, force: true }).catch(() => {})
console.log(`\n${passed} tests passed on ${runtime}${process.exitCode ? ", some FAILED" : ""}`)
