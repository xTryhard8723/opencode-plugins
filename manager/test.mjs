// Tests for the plugin manager (bun test.mjs | node test.mjs). No dependencies, no OpenCode needed.
import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises"
import { readFileSync } from "node:fs"
import { editPlugins, stripJsonc, discover, setEnabled, readState, hardDisabled, sourceId, formatList, statePath } from "./shared.js"
import server, { promptWords, rankSkills, skillHint, featureEnabled } from "./server.js"
import tui, { optionsFor, createManager } from "./tui.js"

const runtime = typeof Bun !== "undefined" ? `bun ${Bun.version}` : `node ${process.version}`
let passed = 0
async function test(name, fn) {
  try {
    await fn()
    passed++
    console.log(`ok   ${name}`)
  } catch (error) {
    process.exitCode = 1
    console.log(`FAIL ${name}\n`, error)
  }
}

const tmp = await mkdtemp(path.join(os.tmpdir(), "oc-pm-"))
const cfg = path.join(tmp, "config")
const project = path.join(tmp, "project")
const env = { OPENCODE_CONFIG_DIR: cfg }
process.env.OPENCODE_CONFIG_DIR = cfg // server/tui use process.env
const SOFT = (id) => `// ${id}: demo plugin\n// opencode-plugin-manager:soft-toggle v1\nconst PLUGIN_ID = "${id}"\nexport default { id: PLUGIN_ID, setup() {} }\n`

await mkdir(path.join(cfg, "plugins", "manager"), { recursive: true })
await mkdir(path.join(project, ".opencode", "plugin"), { recursive: true })
await writeFile(path.join(cfg, "plugins", "memory.js"), SOFT("simple-memory"))
await writeFile(path.join(cfg, "plugins", "guard.js"), SOFT("guard"))
await writeFile(path.join(cfg, "plugins", "manager", "server.js"), readFileSync(new URL("./server.js", import.meta.url)))
await writeFile(path.join(cfg, "plugins", "manager", "tui.js"), "export default { id: 'plugin-manager-tui', setup() {} }\n")
await writeFile(path.join(cfg, "plugins", "thirdparty.js"), "// Someone else's plugin\nexport default {\n  id: \"thirdparty-demo\",\n  setup() {},\n}\n")
await writeFile(path.join(project, ".opencode", "plugin", "local.ts"), SOFT("project-local"))

await test("JSONC config editing keeps comments and other keys; inserts the array when missing", () => {
  const src = `{\n  // my config\n  "model": "x/y", /* keep */\n  "plugins": ["a", { "package": "b" },],\n  "other": "[not, an, array]",\n}\n`
  const out = editPlugins(src, (a) => [...a, "-thirdparty"])
  assert.match(out, /\/\/ my config/)
  assert.match(out, /\/\* keep \*\//)
  assert.match(out, /"other": "\[not, an, array\]"/)
  assert.deepEqual(JSON.parse(stripJsonc(out)).plugins, ["a", { package: "b" }, "-thirdparty"])
  assert.equal(editPlugins(src, (a) => a), src)
  const inserted = editPlugins(`{\n  "model": "x"\n}\n`, () => ["-z"])
  assert.deepEqual(JSON.parse(inserted), { plugins: ["-z"], model: "x" })
  assert.deepEqual(JSON.parse(editPlugins("", () => ["-z"])), { plugins: ["-z"] })
  assert.throws(() => editPlugins("[1]", () => []))
})

await test("discovery: global + project plugins, directory plugins with tui.js, soft vs hard, features, ids from source", () => {
  assert.equal(sourceId(SOFT("x-y")), "x-y")
  assert.equal(sourceId("export default {\n  id: \"abc\",\n}"), "abc")
  const list = discover({ projectDir: project, env })
  const by = Object.fromEntries(list.map((p) => [p.id, p]))
  assert.deepEqual(Object.keys(by).sort(), ["guard", "plugin-manager", "project-local", "simple-memory", "skill-router", "thirdparty-demo"])
  assert.equal(by["simple-memory"].mode, "soft")
  assert.equal(by["thirdparty-demo"].mode, "hard")
  assert.equal(by["project-local"].scope, "project")
  assert.equal(by["plugin-manager"].tui, true)
  assert.equal(by["plugin-manager"].locked, true)
  assert.equal(by["skill-router"].scope, "feature")
  assert.ok(list.every((p) => p.enabled))
  // live state from GET /api/plugin adds package plugins and statuses
  const live = discover({ projectDir: project, env, live: [{ id: "simple-memory", state: { status: "active" } }, { id: "npm-thing", source: { type: "package", target: "npm-thing@1" }, state: { status: "active" } }, { id: "core", source: { type: "builtin" } }] })
  assert.equal(live.find((p) => p.id === "simple-memory").status, "active")
  assert.equal(live.find((p) => p.id === "npm-thing").mode, "hard")
  assert.ok(!live.some((p) => p.id === "core"))
})

await test("a newly dropped-in plugin shows up automatically (no registry to edit)", async () => {
  await writeFile(path.join(cfg, "plugins", "brand-new.js"), SOFT("brand-new"))
  assert.ok(discover({ env }).some((p) => p.id === "brand-new" && p.mode === "soft"))
  await rm(path.join(cfg, "plugins", "brand-new.js"))
})

await test("soft toggle writes plugins-state.json atomically; hard toggle edits opencode.json(c) with -id", async () => {
  let r = setEnabled("simple-memory", false, { env })
  assert.equal(r.mode, "soft")
  assert.deepEqual(readState(env).disabled, ["simple-memory"])
  assert.equal(featureEnabled("skill-router"), true)
  r = setEnabled("simple-memory", true, { env })
  assert.deepEqual(readState(env).disabled, [])
  await writeFile(path.join(cfg, "opencode.jsonc"), `{\n  // keep me\n  "model": "mock/m"\n}\n`)
  r = setEnabled("thirdparty-demo", false, { env })
  assert.equal(r.mode, "hard")
  const text = await readFile(path.join(cfg, "opencode.jsonc"), "utf8")
  assert.match(text, /\/\/ keep me/)
  assert.deepEqual(hardDisabled(env), ["thirdparty-demo"])
  assert.equal(discover({ env }).find((p) => p.id === "thirdparty-demo").enabled, false)
  setEnabled("thirdparty-demo", true, { env })
  assert.deepEqual(hardDisabled(env), [])
  assert.equal(setEnabled("plugin-manager", false, { env }).ok, false)
  assert.equal(setEnabled("nope", false, { env }).ok, false)
  setEnabled("skill-router", false, { env })
  assert.equal(featureEnabled("skill-router"), false)
  setEnabled("skill-router", true, { env })
  assert.equal(featureEnabled("skill-router"), true)
  assert.match(formatList(discover({ env })), /\[on\]  simple-memory\s+soft/)
  assert.equal(statePath(env), path.join(cfg, "plugins-state.json"))
})

await test("TUI: options, /pm command registered, enter toggles and reopens on the same row, toast shown", async () => {
  const opts = optionsFor(discover({ projectDir: project, env }))
  const mem = opts.find((o) => o.value === "simple-memory")
  assert.equal(mem.title, "● simple-memory")
  assert.match(mem.footer, /on · soft/)
  assert.equal(opts.find((o) => o.value === "plugin-manager").footer, "always on")
  assert.equal(opts.find((o) => o.value === "skill-router").category, "Features")
  let layer
  const toasts = []
  const selects = []
  const answers = ["simple-memory", undefined] // enter on simple-memory, then escape
  const ctx = {
    location: { directory: project },
    client: { plugin: { list: async () => ({ data: [] }) } },
    keymap: { layer: (fn) => (layer = fn()) },
    ui: {
      toast: { show: (t) => toasts.push(t) },
      dialog: {
        select: async (o) => (selects.push(o), answers.shift()),
        alert: async () => {},
        clear() {},
      },
    },
  }
  tui.setup(ctx)
  const cmd = layer.commands[0]
  assert.equal(cmd.slash.name, "pm")
  assert.equal(cmd.palette, true)
  const manager = createManager(ctx)
  await manager.open()
  assert.equal(selects.length, 2)
  assert.equal(selects[1].current, "simple-memory")
  assert.equal(selects[1].options.find((o) => o.value === "simple-memory").title, "○ simple-memory")
  assert.match(toasts[0].message, /simple-memory disabled \(soft/)
  assert.deepEqual(readState(env).disabled, ["simple-memory"])
  // ctrl+t action toggles back, ctrl+r only refreshes
  const actionsCtx = { ...ctx, ui: { ...ctx.ui, dialog: { ...ctx.ui.dialog, select: async (o) => (selects.push(o), selects.length === 3 ? (o.actions[0].onTrigger("simple-memory"), undefined) : selects.length === 4 ? (o.actions[1].onTrigger(), undefined) : undefined) } } }
  await createManager(actionsCtx).open()
  assert.deepEqual(readState(env).disabled, [])
  assert.equal(selects.length, 5)
})

await test("skill router: Czech/English prompts map to the right skill, silent when nothing fits", () => {
  const skills = [
    { name: "dotnet-debug", description: "Systematic debugging of C#/.NET bugs, exceptions and hangs: reproduce first, WinForms threading, WCF tracing." },
    { name: "perf-profiler", description: "Measure-first performance hunting in any language: profile CPU, allocations, slow endpoints." },
    { name: "sql-query-doctor", description: "Diagnose and fix slow or locking SQL: EXPLAIN plans, indexes, deadlocks." },
    { name: "hidden", description: "debug bug exception", autoinvoke: false },
  ]
  assert.ok(promptWords("najdi bug ve FileExplorer, nefunguje").includes("debug"))
  assert.equal(rankSkills("najdi bug ve FileExplorer, refresh stromu nefunguje", skills)[0]?.skill.name, "dotnet-debug")
  assert.equal(rankSkills("tenhle endpoint je strašně pomalý, zrychli ho", skills)[0]?.skill.name, "perf-profiler")
  assert.equal(rankSkills("the orders query deadlocks in SQL Server", skills)[0]?.skill.name, "sql-query-doctor")
  assert.deepEqual(rankSkills("hi, how are you?", skills), [])
  assert.ok(!rankSkills("debug this bug exception", skills).some((r) => r.skill.name === "hidden"))
  assert.match(skillHint(rankSkills("najdi bug, nefunguje", skills)), /^<skill-hint>[\s\S]*dotnet-debug[\s\S]*<\/skill-hint>$/)
  assert.equal(skillHint([]), "")
})

await test("server plugin: plugins_list / plugins_toggle tools (guard protected), skill hint injected per prompt, feature toggle", async () => {
  const tools = new Map()
  const hooks = {}
  const ctx = {
    location: { directory: project },
    plugin: { list: async () => [] },
    skill: { list: async () => [{ name: "dotnet-debug", description: "Systematic debugging of C#/.NET bugs and exceptions." }] },
    tool: { transform: async (cb) => cb({ add: (t) => tools.set(t.name, t) }) },
    session: { hook: async (name, cb) => (hooks[name] = cb) },
  }
  await server.setup(ctx)
  assert.equal(server.id, "plugin-manager")
  assert.deepEqual([...tools.keys()].sort(), ["plugins_list", "plugins_toggle"])
  assert.match((await tools.get("plugins_list").execute({})).content, /simple-memory[\s\S]*\/pm/)
  assert.match((await tools.get("plugins_toggle").execute({ id: "guard", enabled: false })).content, /protected/)
  assert.match((await tools.get("plugins_toggle").execute({ id: "injection-guard", enabled: false })).content, /protected/)
  assert.match((await tools.get("plugins_toggle").execute({ id: "simple-memory", enabled: false })).content, /disabled \(soft/)
  assert.match((await tools.get("plugins_toggle").execute({ id: "simple-memory", enabled: true })).content, /enabled \(soft/)
  await hooks.prompt({ sessionID: "s", prompt: { text: "najdi bug ve FileExplorer, refresh nefunguje" } })
  const e = { sessionID: "s", system: [], messages: [] }
  await hooks.context(e)
  assert.match(e.system[0]?.text ?? "", /<skill-hint>.*dotnet-debug/)
  setEnabled("skill-router", false, { env })
  const e2 = { sessionID: "s", system: [], messages: [] }
  await hooks.context(e2)
  assert.equal(e2.system.length, 0)
  setEnabled("skill-router", true, { env })
})

await rm(tmp, { recursive: true, force: true }).catch(() => {})
console.log(`\n${passed} tests passed on ${runtime}${process.exitCode ? ", some FAILED" : ""}`)
