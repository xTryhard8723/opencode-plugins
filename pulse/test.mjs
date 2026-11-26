// Self-contained tests. Run with `bun test.mjs` (the runtime OpenCode 2 uses) or `node test.mjs` (Node 22+).
// Needs git on PATH. Works in a temporary repository; no network.
import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import { mkdtemp, writeFile, readFile, rm, mkdir } from "node:fs/promises"
import { existsSync } from "node:fs"
import plugin, { git, createPulse, createTelemetry, formatStats, shouldAutoCheckpoint, snapshotTree, repoInfo, autoPolicy, repoSize, hugeReason, resetPluginToggleCache } from "./pulse.js"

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

const ID = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }
async function newRepo() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pulse-"))
  await git(["init", "-q", "-b", "main"], { cwd: dir })
  await writeFile(path.join(dir, ".gitignore"), "node_modules/\n*.log\n")
  await writeFile(path.join(dir, "a.txt"), "one\n")
  await mkdir(path.join(dir, "src"))
  await writeFile(path.join(dir, "src", "app.js"), "console.log(1)\n")
  await git(["add", "-A"], { cwd: dir })
  await git(["commit", "-q", "-m", "init"], { cwd: dir, env: ID })
  return dir
}
const state = async (dir) => ({
  status: await git(["status", "--porcelain"], { cwd: dir }),
  head: (await git(["rev-parse", "HEAD"], { cwd: dir })).trim(),
  stash: await git(["stash", "list"], { cwd: dir }),
  index: await git(["diff", "--cached", "--name-status"], { cwd: dir }),
})

await test("checkpoint captures tracked + untracked files without touching worktree, index, HEAD or stash", async () => {
  const dir = await newRepo()
  await writeFile(path.join(dir, "a.txt"), "one\ntwo\n")
  await writeFile(path.join(dir, "staged.txt"), "staged\n")
  await git(["add", "staged.txt"], { cwd: dir })
  await writeFile(path.join(dir, "new.txt"), "untracked\n")
  await writeFile(path.join(dir, "debug.log"), "ignored\n")
  const before = await state(dir)
  const pulse = createPulse({ cwd: () => dir })
  const { checkpoint: cp } = await pulse.create({ label: "before refactor" })
  assert.deepEqual(await state(dir), before, "repository state unchanged")
  assert.equal(cp.files, 3) // a.txt modified, staged.txt + new.txt added (debug.log ignored)
  const files = (await git(["ls-tree", "-r", "--name-only", cp.commit], { cwd: dir })).trim().split("\n").sort()
  assert.deepEqual(files, [".gitignore", "a.txt", "new.txt", "src/app.js", "staged.txt"])
  assert.equal((await git(["show", `${cp.commit}:new.txt`], { cwd: dir })), "untracked\n")
  assert.equal((await git(["rev-parse", `refs/opencode-pulse/${cp.id}`], { cwd: dir })).trim(), cp.commit, "hidden ref protects it from gc")
  const { gitDir } = await repoInfo(dir)
  assert.ok(existsSync(path.join(gitDir, "opencode-pulse-checkpoints.json")))
  assert.ok(!(await readFile(path.join(gitDir, "opencode-pulse-checkpoints.json"), "utf8")).includes("untracked\n"))
  const again = await pulse.create({ label: "no change" })
  assert.equal(again.reused, true)
  await rm(dir, { recursive: true, force: true })
})

await test("diff shows changes since a checkpoint, including untracked files", async () => {
  const dir = await newRepo()
  const pulse = createPulse({ cwd: () => dir })
  await pulse.create({ label: "clean" })
  await writeFile(path.join(dir, "a.txt"), "ONE\n")
  await writeFile(path.join(dir, "src", "extra.js"), "export {}\n")
  const d = await pulse.diff({})
  assert.match(d.summary, /a\.txt/)
  assert.match(d.summary, /src\/extra\.js/)
  assert.match(d.patch, /-one\n\+ONE/)
  const only = await pulse.diff({ checkpoint: "clean", paths: ["src"], stat: true })
  assert.ok(!only.summary.includes("a.txt") && only.patch === "")
  await rm(dir, { recursive: true, force: true })
})

await test("restore of one file and of the whole tree, with an undoable safety checkpoint", async () => {
  const dir = await newRepo()
  const pulse = createPulse({ cwd: () => dir })
  await writeFile(path.join(dir, "notes.md"), "draft 1\n")
  const { checkpoint: good } = await pulse.create({ label: "good" })
  await writeFile(path.join(dir, "a.txt"), "broken\n")
  await writeFile(path.join(dir, "src", "app.js"), "throw 1\n")
  await writeFile(path.join(dir, "notes.md"), "draft 2\n")
  await writeFile(path.join(dir, "junk.tmp"), "junk\n")
  const indexBefore = await git(["diff", "--cached", "--name-status"], { cwd: dir })

  const one = await pulse.restore({ checkpoint: good.id, paths: ["a.txt"] })
  assert.deepEqual(one.restored, ["a.txt"])
  assert.equal(await readFile(path.join(dir, "a.txt"), "utf8"), "one\n")
  assert.equal(await readFile(path.join(dir, "src", "app.js"), "utf8"), "throw 1\n", "other files untouched")

  const all = await pulse.restore({ checkpoint: "good" })
  assert.deepEqual(all.restored.sort(), ["notes.md", "src/app.js"])
  assert.deepEqual(all.deleted, ["junk.tmp"])
  assert.equal(await readFile(path.join(dir, "notes.md"), "utf8"), "draft 1\n")
  assert.ok(!existsSync(path.join(dir, "junk.tmp")))
  assert.equal(await git(["diff", "--cached", "--name-status"], { cwd: dir }), indexBefore, "index untouched")

  const undo = await pulse.restore({ checkpoint: all.safety.id })
  assert.equal(await readFile(path.join(dir, "src", "app.js"), "utf8"), "throw 1\n")
  assert.equal(await readFile(path.join(dir, "junk.tmp"), "utf8"), "junk\n")
  assert.equal(await readFile(path.join(dir, "notes.md"), "utf8"), "draft 2\n")
  assert.ok(undo.safety.auto)
  const list = await pulse.list()
  assert.equal(list.filter((c) => c.auto).length, 3)
  await rm(dir, { recursive: true, force: true })
})

await test("paths with spaces and unicode, empty repository without commits", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pulse-empty-"))
  await git(["init", "-q"], { cwd: dir })
  await writeFile(path.join(dir, "my file ž.txt"), "v1\n")
  const pulse = createPulse({ cwd: () => dir })
  const { checkpoint } = await pulse.create({ label: "first" })
  assert.equal(checkpoint.head, null)
  assert.equal(checkpoint.files, 1)
  await writeFile(path.join(dir, "my file ž.txt"), "v2\n")
  const r = await pulse.restore({ checkpoint: "#1", paths: ["my file ž.txt"] })
  assert.equal(r.restored.length, 1)
  assert.equal(await readFile(path.join(dir, "my file ž.txt"), "utf8"), "v1\n")
  await rm(dir, { recursive: true, force: true })
})

await test("retention prunes automatic checkpoints first and deletes their refs", async () => {
  const dir = await newRepo()
  const pulse = createPulse({ cwd: () => dir, keep: 5, keepAuto: 2 })
  for (let i = 0; i < 4; i++) {
    await writeFile(path.join(dir, "a.txt"), `auto ${i}\n`)
    await pulse.create({ label: `auto ${i}`, auto: true })
  }
  await writeFile(path.join(dir, "a.txt"), "manual\n")
  await pulse.create({ label: "manual" })
  const list = await pulse.list()
  assert.deepEqual(list.map((c) => c.label), ["auto 2", "auto 3", "manual"])
  const refs = (await git(["for-each-ref", "--format=%(refname)", "refs/opencode-pulse/"], { cwd: dir })).trim().split("\n")
  assert.equal(refs.length, 3)
  await rm(dir, { recursive: true, force: true })
})

await test("non-git folders give a clear error", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pulse-nogit-"))
  const pulse = createPulse({ cwd: () => dir })
  await assert.rejects(pulse.create({}), /not inside a git repository/)
  await rm(dir, { recursive: true, force: true })
})

await test("telemetry counts calls, durations, errors, files and context size", async () => {
  const t = createTelemetry()
  t.prompt("s1")
  t.request("s1", { messages: [{ role: "user", content: [{ type: "text", text: "x".repeat(4000) }] }], system: [], tools: {} })
  t.before("s1", "c1", "read")
  t.after("s1", "c1", "read", "completed", undefined, { path: "a.ts" }, "/p")
  t.before("s1", "c2", "edit")
  t.after("s1", "c2", "edit", "completed", undefined, { path: "/p/src/a.ts" }, "/p")
  t.before("s1", "c3", "shell")
  t.after("s1", "c3", "shell", "error", { message: "exit code 1\nmore" }, { command: "npm test" }, "/p")
  const s = t.get("s1")
  assert.equal(s.tools.get("read").calls, 1)
  assert.equal(s.tools.get("shell").errors, 1)
  assert.deepEqual([...s.files], [path.join("src", "a.ts")])
  assert.ok(s.peakContextChars > 4000)
  const text = formatStats(s)
  assert.match(text, /1 prompt\(s\), 1 model request\(s\), 3 tool call\(s\), 1 error\(s\)/)
  assert.match(text, /~1,0\d\d tokens/)
  assert.match(text, /shell: exit code 1$/m)
})

await test("auto-checkpoint triggers only for file-changing tools", () => {
  assert.ok(shouldAutoCheckpoint("write", {}))
  assert.ok(shouldAutoCheckpoint("edit", {}))
  assert.ok(shouldAutoCheckpoint("shell", { command: "sed -i 's/a/b/' x" }))
  assert.ok(shouldAutoCheckpoint("shell", { command: "echo hi > out.txt" }))
  assert.ok(shouldAutoCheckpoint("shell", { command: "git checkout -- ." }))
  assert.ok(!shouldAutoCheckpoint("shell", { command: "npm test 2>&1" }))
  assert.ok(!shouldAutoCheckpoint("shell", { command: "git status && ls -la" }))
  assert.ok(!shouldAutoCheckpoint("read", { path: "a" }))
})

await test("plugin wiring: tools registered, auto-checkpoint once per prompt, stats tool", async () => {
  const dir = await newRepo()
  const tools = []
  const hooks = {}
  const ctx = {
    options: {},
    location: { directory: dir },
    tool: { transform: async (fn) => fn({ add: (x) => tools.push(x) }), hook: async (n, fn) => (hooks["tool." + n] = fn) },
    session: { hook: async (n, fn) => (hooks["session." + n] = fn) },
  }
  delete process.env.OPENCODE_PULSE_AUTO
  await plugin.setup(ctx)
  assert.equal(plugin.id, "pulse")
  assert.deepEqual(tools.map((x) => x.name).sort(), ["pulse_checkpoint", "pulse_checkpoints", "pulse_diff", "pulse_restore", "pulse_stats"])
  assert.ok(tools.every((x) => x.options?.codemode === false))
  await hooks["session.prompt"]({ sessionID: "s" })
  await hooks["session.context"]({ sessionID: "s", messages: [], system: [], tools: {} })
  await writeFile(path.join(dir, "a.txt"), "user edit before agent\n")
  for (const [i, tool] of ["edit", "write"].entries()) {
    await hooks["tool.execute.before"]({ sessionID: "s", id: "e" + i, tool, input: { path: "a.txt" } })
    await writeFile(path.join(dir, "a.txt"), `agent edit ${i}\n`)
    await hooks["tool.execute.after"]({ sessionID: "s", id: "e" + i, tool, input: { path: "a.txt" }, status: "completed", result: {} })
  }
  const list = tools.find((x) => x.name === "pulse_checkpoints")
  const listed = (await list.execute({}, { sessionID: "s" })).content
  assert.match(listed, /1 checkpoint\(s\)/)
  assert.match(listed, /\[auto\] auto: before edit \(prompt 1\)/)
  const diff = (await tools.find((x) => x.name === "pulse_diff").execute({}, {})).content
  assert.match(diff, /-user edit before agent\n\+agent edit 1/)
  const restored = (await tools.find((x) => x.name === "pulse_restore").execute({ checkpoint: "latest" }, { sessionID: "s" })).content
  assert.match(restored, /Restored 1 file/)
  assert.equal(await readFile(path.join(dir, "a.txt"), "utf8"), "user edit before agent\n")
  const stats = (await tools.find((x) => x.name === "pulse_stats").execute({}, { sessionID: "s" })).content
  assert.match(stats, /2 tool call\(s\)/)
  assert.match(stats, /files modified \(1\): a\.txt/)
  await rm(dir, { recursive: true, force: true })
})

await test("huge-repo safeguard: policy parsing, size probe, auto-checkpoints pause but manual ones work", async () => {
  assert.deepEqual(autoPolicy({}, {}), { mode: "auto", maxFiles: 5000, maxProjects: 20, maxMs: 2000 })
  assert.equal(autoPolicy({}, { OPENCODE_PULSE_AUTO_CHECKPOINT: "on" }).mode, "on")
  assert.equal(autoPolicy({}, { OPENCODE_PULSE_AUTO: "0" }).mode, "off")
  assert.equal(autoPolicy({ maxProjects: 3 }, { OPENCODE_PULSE_MAX_FILES: "10" }).maxFiles, 10)
  assert.equal(hugeReason({ files: 10, projects: 1 }, autoPolicy({}, {})), undefined)
  assert.match(hugeReason({ files: 9000, projects: 1 }, autoPolicy({}, {})), /9000 tracked files/)
  const dir = await newRepo()
  for (let i = 0; i < 4; i++) {
    await mkdir(path.join(dir, `P${i}`), { recursive: true })
    await writeFile(path.join(dir, `P${i}`, `P${i}.csproj`), "<Project />\n")
  }
  await git(["add", "-A"], { cwd: dir })
  await git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "p"], { cwd: dir })
  const size = await repoSize(await repoInfo(dir))
  assert.equal(size.projects, 4)
  process.env.OPENCODE_PULSE_MAX_PROJECTS = "3"
  try {
    const tools = []
    const hooks = {}
    const ctx = {
      options: {},
      location: { directory: dir },
      tool: { transform: async (fn) => fn({ add: (x) => tools.push(x) }), hook: async (n, fn) => (hooks["tool." + n] = fn) },
      session: { hook: async (n, fn) => (hooks["session." + n] = fn) },
    }
    await plugin.setup(ctx)
    await hooks["session.prompt"]({ sessionID: "s" })
    await writeFile(path.join(dir, "a.txt"), "x\n")
    await hooks["tool.execute.before"]({ sessionID: "s", id: "w", tool: "write", input: { path: "a.txt" } })
    await hooks["tool.execute.after"]({ sessionID: "s", id: "w", tool: "write", input: { path: "a.txt" }, status: "completed", result: {} })
    const listed = (await tools.find((x) => x.name === "pulse_checkpoints").execute({}, { sessionID: "s" })).content
    assert.doesNotMatch(listed, /\[auto\]/)
    const stats = (await tools.find((x) => x.name === "pulse_stats").execute({}, { sessionID: "s" })).content
    assert.match(stats, /auto-checkpoint: paused[\s\S]*4 project files > OPENCODE_PULSE_MAX_PROJECTS=3/)
    const manual = (await tools.find((x) => x.name === "pulse_checkpoint").execute({ label: "manual" }, { sessionID: "s" })).content
    assert.match(manual, /manual/)
  } finally {
    delete process.env.OPENCODE_PULSE_MAX_PROJECTS
  }
  await rm(dir, { recursive: true, force: true })
})

await test("plugin manager soft toggle: disabled pulse takes no checkpoints and its tools refuse", async () => {
  const dir = await newRepo()
  const stateFile = path.join(dir, "..", path.basename(dir) + "-state.json")
  process.env.OPENCODE_PLUGINS_STATE = stateFile
  resetPluginToggleCache()
  try {
    await writeFile(stateFile, JSON.stringify({ version: 1, disabled: ["pulse"] }))
    const tools = []
    const hooks = {}
    const ctx = {
      options: {},
      location: { directory: dir },
      tool: { transform: async (fn) => fn({ add: (x) => tools.push(x) }), hook: async (n, fn) => (hooks["tool." + n] = fn) },
      session: { hook: async (n, fn) => (hooks["session." + n] = fn) },
    }
    await plugin.setup(ctx)
    const event = { sessionID: "s", messages: [], system: [], tools: { pulse_diff: {}, read: {} } }
    await hooks["session.context"](event)
    assert.deepEqual(Object.keys(event.tools), ["read"])
    await hooks["session.prompt"]({ sessionID: "s" })
    await hooks["tool.execute.before"]({ sessionID: "s", id: "w", tool: "write", input: { path: "a.txt" } })
    assert.match((await tools.find((x) => x.name === "pulse_checkpoints").execute({}, { sessionID: "s" })).content, /disabled in the plugin manager/)
    await writeFile(stateFile, JSON.stringify({ version: 1, disabled: [] }))
    assert.match((await tools.find((x) => x.name === "pulse_checkpoints").execute({}, { sessionID: "s" })).content, /No checkpoints|0 checkpoint/)
  } finally {
    delete process.env.OPENCODE_PLUGINS_STATE
    resetPluginToggleCache()
    await rm(stateFile, { force: true })
  }
  await rm(dir, { recursive: true, force: true })
})

console.log(`\n${passed} passed (${runtime})`)
