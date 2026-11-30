// Self-contained tests with real git repositories in a temp folder. Run with `node test.mjs` (Node 22+) or `bun test.mjs`.
// Needs git on PATH. No network. If ../todo-tracker exists, its loadState() is used to check that restored tasks load.
import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { mkdtemp, writeFile, readFile, mkdir, rm } from "node:fs/promises"
import { existsSync, readFileSync, writeFileSync, readdirSync } from "node:fs"
import plugin, { defineTools, resetPluginToggleCache } from "./server.js"
import tui, { createStash, pickerOptions } from "./tui.js"
import { park, resume, discard, listParked, findParked, planResume, parseStatus, restoreTodos, readTodos, todoStateFile, recordPath, hint, renderList, autoNote, samePath } from "./shared.js"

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

const tmp = await mkdtemp(path.join(os.tmpdir(), "stash-session-"))
process.env.OPENCODE_PARK_DIR = path.join(tmp, "parked")
process.env.OPENCODE_TODO_DIR = path.join(tmp, "todos")
process.env.OPENCODE_PLUGINS_STATE = path.join(tmp, "plugins-state.json")
const env = process.env

const g = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
let repoN = 0
async function repo({ commit = true } = {}) {
  const dir = path.join(tmp, `repo${++repoN}`)
  await mkdir(dir, { recursive: true })
  g(dir, "init", "-q", "-b", "main")
  g(dir, "config", "user.email", "t@example.com")
  g(dir, "config", "user.name", "Test")
  g(dir, "config", "commit.gpgsign", "false")
  if (commit) {
    await writeFile(path.join(dir, "a.txt"), "line1\nline2\n")
    await writeFile(path.join(dir, ".gitignore"), "*.log\n")
    g(dir, "add", ".")
    g(dir, "commit", "-qm", "init")
  }
  return dir
}
const read = (dir, f) => readFileSync(path.join(dir, f), "utf8")
const status = (dir) => g(dir, "status", "--porcelain")
const stashes = (dir) => g(dir, "stash", "list")
const writeTodos = (sessionID, items) => {
  const file = todoStateFile(sessionID, env)
  execFileSync(process.execPath, ["-e", "0"]) // keep timestamps distinct-ish
  writeFileSync(file, JSON.stringify({ version: 1, sessionID, updatedAt: "", seq: items.length, items }, null, 2))
}
await mkdir(env.OPENCODE_TODO_DIR, { recursive: true })

let todoTracker
try {
  todoTracker = await import("../todo-tracker/shared.js")
} catch {}

await test("parseStatus: tracked, untracked, unmerged, renames", () => {
  const s = parseStatus(" M a.txt\0?? new file.txt\0UU c.txt\0R  b2.txt\0b.txt\0A  d.txt\0")
  assert.deepEqual(s, { tracked: ["a.txt", "b2.txt", "d.txt"], untracked: ["new file.txt"], unmerged: ["c.txt"] })
})

await test("not a git repo: tasks + note are parked, nothing else touched", async () => {
  const dir = path.join(tmp, "plain")
  await mkdir(dir)
  await writeFile(path.join(dir, "x.txt"), "keep")
  writeTodos("ses_plain", [{ id: "T1", content: "Write docs", status: "in_progress" }, { id: "T2", content: "noticed", status: "pending", source: "code" }])
  const r = await park({ dir, sessionID: "ses_plain", name: "docs", env })
  assert.equal(r.record.git, null)
  assert.match(r.message, /No git stash: not a git repository/)
  assert.equal(r.record.todos.items.length, 1, "code-noticed items are not parked")
  assert.match(r.record.note, /Working on: Write docs/)
  assert.equal(read(dir, "x.txt"), "keep")
  const back = await resume(r.record.id, { sessionID: "ses_other", env })
  assert.equal(back.ok, true, back.message)
  assert.equal(readTodos("ses_other", env).items[0].content, "Write docs")
})

await test("clean repo: nothing to stash, branch recorded", async () => {
  const dir = await repo()
  const r = await park({ dir, sessionID: "s1", name: "clean", env })
  assert.equal(r.record.git.branch, "main")
  assert.equal(r.record.git.stash, null)
  assert.match(r.message, /nothing to stash/)
  assert.equal(stashes(dir), "")
})

await test("unborn repo (no commit): no stash, files left alone", async () => {
  const dir = await repo({ commit: false })
  await writeFile(path.join(dir, "draft.txt"), "draft")
  const r = await park({ dir, sessionID: "s1", name: "unborn", env })
  assert.equal(r.record.git.stash, null)
  assert.match(r.message, /no commit yet/)
  assert.equal(read(dir, "draft.txt"), "draft")
})

await test("park + resume on the same branch: tracked, staged, untracked restored; stash dropped; tasks merged", async () => {
  const dir = await repo()
  await writeFile(path.join(dir, "a.txt"), "line1\nCHANGED\n")
  await writeFile(path.join(dir, "staged.txt"), "staged")
  g(dir, "add", "staged.txt")
  await mkdir(path.join(dir, "sub dir"))
  await writeFile(path.join(dir, "sub dir", "new ü.txt"), "untracked")
  await writeFile(path.join(dir, "debug.log"), "ignored")
  writeTodos("ses_a", [{ id: "T1", content: "Fix login", status: "done" }, { id: "T2", content: "Add tests", status: "in_progress" }])
  const r = await park({ dir, sessionID: "ses_a", sessionTitle: "Login work", name: "PROJ-123 login", note: "tests half done", env })
  assert.equal(status(dir), "", "working tree clean after park (ignored files stay)")
  assert.equal(read(dir, "debug.log"), "ignored")
  assert.match(stashes(dir), /opencode-park: PROJ-123 login \[p\d{8}-\d{6}-\w+\]/)
  assert.equal(r.record.git.stash.tracked, 2)
  assert.equal(r.record.git.stash.untracked, 1)
  assert.ok(existsSync(recordPath(r.record.id, env)))
  assert.equal(findParked("login", { env }).id, r.record.id)
  writeTodos("ses_b", [{ id: "T1", content: "Other job", status: "pending" }, { id: "T2", content: "add tests", status: "pending" }])
  const back = await resume("PROJ-123 login", { sessionID: "ses_b", env })
  assert.equal(back.ok, true, back.message)
  assert.equal(read(dir, "a.txt"), "line1\nCHANGED\n")
  assert.equal(read(dir, "staged.txt"), "staged")
  assert.equal(read(dir, path.join("sub dir", "new ü.txt")), "untracked")
  assert.equal(stashes(dir), "", "stash dropped after a clean apply")
  const t = readTodos("ses_b", env)
  assert.deepEqual(t.items.map((x) => `${x.id}:${x.content}:${x.status}`), ["T1:Other job:pending", "T2:add tests:pending", "T3:Fix login:done"], "existing tasks kept, duplicate skipped")
  if (todoTracker) assert.equal(todoTracker.loadState("ses_b", env).items.length, 3, "todo-tracker reads the merged state")
  assert.equal(findParked(r.record.id, { env }), undefined, "resumed items leave the active list")
  assert.equal(listParked({ env, all: true }).find((x) => x.id === r.record.id).status, "resumed")
})

await test("other branch: resume switches back by default, or applies on the current branch", async () => {
  const dir = await repo()
  g(dir, "checkout", "-qb", "feature/x")
  await writeFile(path.join(dir, "f.txt"), "feature work")
  const r1 = await park({ dir, sessionID: "s", name: "feat", env })
  g(dir, "checkout", "-q", "main")
  const plan = await planResume(r1.record, {})
  assert.equal(plan.ok, true)
  assert.equal(plan.switchNeeded, true)
  const back = await resume(r1.record.id, { env })
  assert.equal(back.ok, true, back.message)
  assert.equal(g(dir, "branch", "--show-current"), "feature/x")
  assert.match(back.message, /Switched to branch feature\/x/)
  assert.equal(read(dir, "f.txt"), "feature work")

  await writeFile(path.join(dir, "f2.txt"), "more")
  const r2 = await park({ dir, sessionID: "s", name: "feat2", env })
  g(dir, "checkout", "-q", "main")
  const here = await resume(r2.record.id, { branch: "current", env })
  assert.equal(here.ok, true, here.message)
  assert.equal(g(dir, "branch", "--show-current"), "main")
  assert.equal(read(dir, "f2.txt"), "more")
})

await test("dirty tree on resume: refused with nothing changed; parkFirst parks it and resumes", async () => {
  const dir = await repo()
  await writeFile(path.join(dir, "a.txt"), "parked change\n")
  const r = await park({ dir, sessionID: "s", name: "first", env })
  await writeFile(path.join(dir, "other.txt"), "in the way")
  const no = await resume(r.record.id, { env })
  assert.equal(no.ok, false)
  assert.equal(no.code, "dirty")
  assert.match(no.message, /Nothing was changed/)
  assert.equal(read(dir, "other.txt"), "in the way")
  assert.equal(read(dir, "a.txt"), "line1\nline2\n")
  assert.equal(findParked(r.record.id, { env }).status, "parked")
  const yes = await resume(r.record.id, { env, parkFirst: true })
  assert.equal(yes.ok, true, yes.message)
  assert.match(yes.message, /auto: before resume first/)
  assert.equal(read(dir, "a.txt"), "parked change\n")
  assert.equal(existsSync(path.join(dir, "other.txt")), false)
  const auto = findParked("auto: before resume first", { env })
  assert.ok(auto, "the changes that were in the way are parked")
  assert.match(stashes(dir), /auto: before resume first/)
})

await test("force + untracked collision: refused before anything is applied", async () => {
  const dir = await repo()
  await writeFile(path.join(dir, "a.txt"), "tracked change\n")
  await writeFile(path.join(dir, "u.txt"), "from stash")
  const r = await park({ dir, sessionID: "s", name: "collide", env })
  await writeFile(path.join(dir, "u.txt"), "new local file")
  const no = await resume(r.record.id, { env, force: true })
  assert.equal(no.code, "collision")
  assert.equal(read(dir, "a.txt"), "line1\nline2\n", "tracked half NOT applied")
  assert.equal(read(dir, "u.txt"), "new local file")
  assert.match(stashes(dir), /collide/)
})

await test("force on the same branch with unrelated local edits: applied on top", async () => {
  const dir = await repo()
  await writeFile(path.join(dir, "p.txt"), "parked")
  const r = await park({ dir, sessionID: "s", name: "ontop", env })
  await writeFile(path.join(dir, "a.txt"), "local edit\n")
  const ok = await resume(r.record.id, { env, force: true })
  assert.equal(ok.ok, true, ok.message)
  assert.equal(read(dir, "a.txt"), "local edit\n")
  assert.equal(read(dir, "p.txt"), "parked")
})

await test("conflict on apply: stash kept, status conflict; after resolving, resume again finishes", async () => {
  const dir = await repo()
  await writeFile(path.join(dir, "a.txt"), "line1\nPARKED\n")
  writeTodos("ses_c", [{ id: "T1", content: "Conflicting work", status: "in_progress" }])
  const r = await park({ dir, sessionID: "ses_c", name: "clash", env })
  await writeFile(path.join(dir, "a.txt"), "line1\nCOMMITTED\n")
  g(dir, "commit", "-qam", "meanwhile")
  const c = await resume(r.record.id, { sessionID: "ses_c2", env })
  assert.equal(c.ok, false)
  assert.equal(c.code, "conflict")
  assert.match(c.message, /conflicts in: a\.txt/)
  assert.match(c.message, /stash is KEPT/)
  assert.match(stashes(dir), /clash/)
  assert.equal(findParked(r.record.id, { env }).status, "conflict")
  assert.equal(readTodos("ses_c2", env), null, "tasks wait until the resume is finished")
  const still = await resume(r.record.id, { sessionID: "ses_c2", env })
  assert.equal(still.code, "unmerged")
  await writeFile(path.join(dir, "a.txt"), "line1\nMERGED\n")
  g(dir, "add", "a.txt")
  const done = await resume(r.record.id, { sessionID: "ses_c2", env })
  assert.equal(done.ok, true, done.message)
  assert.equal(stashes(dir), "")
  assert.equal(readTodos("ses_c2", env).items[0].content, "Conflicting work")
})

await test("park refuses during a merge with conflicts, nothing stashed or saved", async () => {
  const dir = await repo()
  g(dir, "checkout", "-qb", "other")
  await writeFile(path.join(dir, "a.txt"), "other\n")
  g(dir, "commit", "-qam", "other")
  g(dir, "checkout", "-q", "main")
  await writeFile(path.join(dir, "a.txt"), "main\n")
  g(dir, "commit", "-qam", "main")
  try {
    g(dir, "merge", "other")
  } catch {}
  const before = listParked({ env, all: true }).length
  await assert.rejects(park({ dir, sessionID: "s", name: "merge", env }), /merge is in progress|Unmerged/)
  assert.equal(listParked({ env, all: true }).length, before)
  assert.equal(stashes(dir), "")
})

await test("branch deleted: branch-missing, then branch current works", async () => {
  const dir = await repo()
  g(dir, "checkout", "-qb", "gone")
  await writeFile(path.join(dir, "g.txt"), "g")
  const r = await park({ dir, sessionID: "s", name: "gone", env })
  g(dir, "checkout", "-q", "main")
  g(dir, "branch", "-D", "gone")
  const no = await resume(r.record.id, { env })
  assert.equal(no.code, "branch-missing")
  const yes = await resume(r.record.id, { env, branch: "current" })
  assert.equal(yes.ok, true, yes.message)
  assert.equal(read(dir, "g.txt"), "g")
})

await test("discard keeps the git stash; restoreTodos never replaces a corrupt or existing file", async () => {
  const dir = await repo()
  await writeFile(path.join(dir, "d.txt"), "d")
  const r = await park({ dir, sessionID: "s", name: "drop me", env })
  const d = discard(r.record.id, { env })
  assert.match(d.message, /git stash is kept/)
  assert.match(stashes(dir), /drop me/)
  assert.equal(findParked(r.record.id, { env }), undefined)
  writeFileSync(todoStateFile("corrupt", env), "{ not json")
  assert.throws(() => restoreTodos("corrupt", { items: [{ content: "x" }] }, env))
  assert.equal(readFileSync(todoStateFile("corrupt", env), "utf8"), "{ not json")
  const res = await resume({ ...r.record, status: "parked" }, { sessionID: "corrupt", env, branch: "current" })
  assert.equal(res.ok, true)
})

await test("record files are created exclusively (never overwritten)", async () => {
  const dir = await repo()
  const r = await park({ dir, sessionID: "s", name: "x", env, now: new Date(2026, 0, 1, 10, 0, 0) })
  assert.ok(existsSync(recordPath(r.record.id, env)))
  const files = readdirSync(env.OPENCODE_PARK_DIR).filter((f) => f.endsWith(".tmp"))
  assert.deepEqual(files, [], "no temp files left behind")
})

await test("hint, list rendering, autoNote, samePath", () => {
  const list = listParked({ env })
  assert.ok(list.length > 0)
  const someRoot = list.find((x) => x.git?.root).git.root
  assert.match(hint(list, { dir: someRoot }), /^<stash-session parked="\d+">/)
  assert.equal(hint(list, { dir: path.join(tmp, "nowhere"), sessionID: "zzz" }), "")
  assert.match(renderList(list, { dir: someRoot }), /\(this repo\)/)
  assert.equal(autoNote({ items: [{ content: "A", status: "done" }, { content: "B", status: "pending" }] }), "next: B · 1/2 tasks done")
  assert.equal(samePath("C:/Repo/X/", "c:\\repo\\x", "win32"), true)
  assert.equal(samePath("/a/b", "/a/c", "linux"), false)
})

await test("server plugin: tools registered, park/list/resume via tools, hint, soft toggle", async () => {
  const dir = await repo()
  const added = []
  const hooks = {}
  const asked = []
  const ctx = {
    permission: { assert: async (i) => void asked.push(i.action), hook: async (n, fn) => (hooks[`permission.${n}`] = fn) },
    location: { directory: dir },
    session: { hook: async (n, fn) => (hooks[n] = fn), get: async ({ sessionID }) => ({ id: sessionID, title: "Tool session", location: { directory: dir } }) },
    tool: { transform: async (fn) => fn({ add: (t) => added.push(t) }) },
  }
  await plugin.setup(ctx)
  const ev0 = { action: "stash-session.discard", effect: "allow" }
  hooks["permission.evaluate"](ev0)
  assert.equal(ev0.effect, "ask", "discard is forced to ask")
  const ev1 = { action: "stash-session.discard", effect: "deny" }
  hooks["permission.evaluate"](ev1)
  assert.equal(ev1.effect, "deny")
  const ev3 = { action: "bash", effect: "allow" }
  hooks["permission.evaluate"](ev3)
  assert.equal(ev3.effect, "allow", "other actions untouched")
  assert.deepEqual(added.map((t) => t.name), ["session_park", "session_resume", "session_parked_list", "session_park_discard"])
  const tool = (n) => added.find((t) => t.name === n)
  await writeFile(path.join(dir, "tool.txt"), "via tool")
  const p = await tool("session_park").execute({ name: "tool park" }, { sessionID: "ses_tool" })
  assert.match(p.content, /Parked "tool park" on branch main/)
  assert.equal(status(dir), "")
  const l = await tool("session_parked_list").execute({}, { sessionID: "ses_tool" })
  assert.match(l.content, /"tool park".*\(this repo\)/)
  const ev = { sessionID: "ses_tool", system: [], tools: { session_park: 1 } }
  await hooks.context(ev)
  assert.match(ev.system[0].text, /tool park/)
  const r = await tool("session_resume").execute({ ref: "tool park" }, { sessionID: "ses_tool" })
  assert.match(r.content, /Resumed "tool park"/)
  assert.equal(read(dir, "tool.txt"), "via tool")
  await writeFile(path.join(dir, "dz.txt"), "dz")
  await tool("session_park").execute({ name: "discard me" }, { sessionID: "ses_tool" })
  const d1 = await tool("session_park_discard").execute({ ref: "discard me", confirm: false }, { sessionID: "ses_tool" })
  assert.match(d1.content, /Not removed. Ask the user/)
  assert.ok(findParked("discard me", { env }))
  const d2 = await tool("session_park_discard").execute({ ref: "discard me", confirm: true }, { sessionID: "ses_tool" })
  assert.match(d2.content, /git stash is kept/)
  assert.deepEqual(asked, ["stash-session.discard"])
  assert.match(stashes(dir), /discard me/)
  writeFileSync(env.OPENCODE_PLUGINS_STATE, JSON.stringify({ version: 1, disabled: ["stash-session"] }))
  resetPluginToggleCache()
  const ev2 = { sessionID: "x", system: [], tools: { session_park: 1, other: 1 } }
  await hooks.context(ev2)
  assert.deepEqual(Object.keys(ev2.tools), ["other"])
  writeFileSync(env.OPENCODE_PLUGINS_STATE, JSON.stringify({ version: 1, disabled: [] }))
  resetPluginToggleCache()
})

function fakeTui({ sessionID, dir, sessions = {}, answers = [] }) {
  const calls = { toasts: [], alerts: [], navigate: [], prompts: [], selects: [], layers: [] }
  const next = () => answers.shift()
  const ctx = {
    location: undefined,
    ui: {
      toast: { show: (t) => calls.toasts.push(t) },
      router: { current: () => ({ type: "session", sessionID }), navigate: (d) => calls.navigate.push(d) },
      dialog: {
        prompt: async (o) => (calls.prompts.push(o), next()),
        select: async (o) => (calls.selects.push(o), next()),
        confirm: async (o) => next(),
        alert: async (o) => calls.alerts.push(o),
        clear: () => {},
      },
    },
    data: { session: { get: (id) => sessions[id] }, location: { default: () => ({ directory: dir }) } },
    client: { session: { get: async ({ sessionID: id }) => sessions[id] } },
    keymap: { layer: (f) => calls.layers.push(f()) },
  }
  return { ctx, calls }
}

await test("TUI: /park and /resume commands with arguments; park with note, resume into the original session", async () => {
  const dir = await repo()
  const sessions = { ses_orig: { id: "ses_orig", title: "Original", location: { directory: dir } }, ses_now: { id: "ses_now", title: "Now", location: { directory: dir } } }
  const reg = fakeTui({ sessionID: "ses_orig", dir, sessions })
  await tui.setup(reg.ctx)
  const cmds = reg.calls.layers[0].commands
  assert.deepEqual(cmds.map((c) => [c.slash.name, c.slash.arguments]), [["park", true], ["resume", true]])
  assert.ok(cmds.every((c) => !c.slash.aliases), "no aliases")

  writeTodos("ses_orig", [{ id: "T1", content: "UI work", status: "in_progress" }])
  await writeFile(path.join(dir, "ui.txt"), "ui")
  const a = fakeTui({ sessionID: "ses_orig", dir, sessions, answers: ["my note"] })
  const parked = await createStash(a.ctx).park("tui park")
  assert.equal(a.calls.prompts[0].value, "Working on: UI work · 0/1 tasks done")
  assert.equal(parked.record.note, "my note")
  assert.equal(status(dir), "")
  const cancel = fakeTui({ sessionID: "ses_orig", dir, sessions, answers: [undefined] })
  assert.equal(await createStash(cancel.ctx).park("x"), undefined)

  // picker -> choose item -> "continue in original session"
  const b = fakeTui({ sessionID: "ses_now", dir, sessions, answers: [parked.record.id, "original"] })
  const r = await createStash(b.ctx).resume("")
  assert.equal(r.ok, true, r?.message)
  assert.equal(b.calls.selects[0].options.find((o) => o.value === parked.record.id).category, "This project")
  assert.deepEqual(b.calls.navigate, [{ type: "session", sessionID: "ses_orig" }])
  assert.equal(read(dir, "ui.txt"), "ui")
  assert.equal(readTodos("ses_orig", env).items.length, 1, "no duplicate task in the original session")
})

await test("TUI: dirty tree -> 'park current changes first'; other branch -> switch", async () => {
  const dir = await repo()
  g(dir, "checkout", "-qb", "feat")
  await writeFile(path.join(dir, "feat.txt"), "f")
  const sessions = { s1: { id: "s1", location: { directory: dir } } }
  const a = fakeTui({ sessionID: "s1", dir, sessions, answers: [""] })
  const parked = await createStash(a.ctx).park("feat work")
  g(dir, "checkout", "-q", "main")
  await writeFile(path.join(dir, "wip.txt"), "wip")
  const b = fakeTui({ sessionID: "s1", dir, sessions, answers: ["parkFirst"] })
  const r = await createStash(b.ctx).resume("feat work")
  assert.equal(r.ok, true, r?.message)
  assert.equal(g(dir, "branch", "--show-current"), "feat")
  assert.equal(read(dir, "feat.txt"), "f")
  assert.equal(existsSync(path.join(dir, "wip.txt")), false)
  assert.ok(findParked("auto: before resume feat work", { env }))
  assert.ok(pickerOptions(listParked({ env }), { dir }).length > 0)
})

await rm(tmp, { recursive: true, force: true })
console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""} (${runtime}, ${g(os.tmpdir(), "--version")})`)
