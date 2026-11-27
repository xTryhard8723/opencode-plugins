// Self-contained tests. Run with `bun test.mjs` or `node test.mjs` (Node 22+). No network.
import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises"
import plugin, { defineTools, mirrorTodowrite, mentionedTasks, resetPluginToggleCache } from "./server.js"
import tui, { viewOf, dialogOptions, createTodosDialog } from "./tui.js"
import { normStatus, setPlan, updateItem, emptyState, render, reminder, scanTodos, newTodos, syncCodeTodos, counts, loadState, stateFile } from "./shared.js"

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
const dir = await mkdtemp(path.join(os.tmpdir(), "todo-"))
process.env.OPENCODE_TODO_DIR = path.join(dir, "state")
process.env.OPENCODE_PLUGINS_STATE = path.join(dir, "plugins-state.json")

await test("status normalisation", () => {
  assert.equal(normStatus("completed"), "done")
  assert.equal(normStatus("In Progress"), "in_progress")
  assert.equal(normStatus("todo"), "pending")
  assert.equal(normStatus("canceled"), "cancelled")
  assert.equal(normStatus("weird", "in_progress"), "in_progress")
})

await test("plan: replace keeps ids by text, append, update by id/index/text, render + progress", () => {
  const s = emptyState("s")
  setPlan(s, ["Explore code", { content: "Implement API", status: "in_progress", assignee: "subagent:general" }, "Verify build"])
  assert.deepEqual(s.items.map((x) => x.id), ["T1", "T2", "T3"])
  setPlan(s, [{ content: "implement api" }, "Write tests", "Explore code"])
  assert.deepEqual(s.items.map((x) => `${x.id}:${x.status}`), ["T2:in_progress", "T4:pending", "T1:pending"])
  setPlan(s, ["Review diff"], { mode: "append" })
  assert.equal(s.items.at(-1).id, "T5")
  updateItem(s, { id: "T1", status: "done" })
  updateItem(s, { id: "2", status: "completed" }) // position 2 = T4
  updateItem(s, { id: "review", status: "cancelled", note: "not needed" })
  assert.throws(() => updateItem(s, { id: "T99" }), /No task "T99"/)
  const c = counts(s)
  assert.deepEqual([c.total, c.done, c.active, c.pending], [3, 2, 1, 0])
  const out = render(s)
  assert.match(out, /Tasks \[2\/3 67%\] ███████░░░/)
  assert.match(out, /▶ T2 +implement api  \[subagent:general\]/)
  assert.match(out, /✗ T5 +Review diff  — not needed/)
})

await test("reminder only while tasks are open", () => {
  const s = emptyState("s")
  assert.equal(reminder(s), "")
  setPlan(s, [{ content: "A", status: "done" }, { content: "B", status: "in_progress" }, "C"])
  const r = reminder(s)
  assert.match(r, /^<todo-tracker done="1" total="3" open="2">/)
  assert.match(r, /Do not tell the user the work is finished/)
  assert.ok(r.indexOf("▶ T2") < r.indexOf("○ T3"))
  updateItem(s, { id: "T2", status: "done" })
  updateItem(s, { id: "T3", status: "cancelled" })
  assert.equal(reminder(s), "")
})

await test("TODO/FIXME scanner: only newly introduced comments, sync removes fixed ones", () => {
  assert.deepEqual(scanTodos("x // TODO: a\n# FIXME b\n/* HACK(c): d */\n<!-- TODO e -->\n' TODO vb\nconst todo = 1").map((t) => `${t.tag}:${t.text}:${t.line}`), ["TODO:a:1", "FIXME:b:2", "HACK:d:3", "TODO:e:4", "TODO:vb:5"])
  const before = "a\n// TODO: old\n"
  const after = "a\n// TODO: old\n// FIXME: new thing\n"
  assert.deepEqual(newTodos(before, after).map((t) => t.text), ["new thing"])
  const s = emptyState("s")
  setPlan(s, ["Main task"])
  syncCodeTodos(s, "src/a.cs", newTodos(before, after), after)
  assert.equal(s.items.at(-1).content, "FIXME src/a.cs:3 — new thing")
  assert.match(reminder(s), /Noticed 1 new TODO\/FIXME comment\(s\) in edited files \(not blocking\): src\/a\.cs:3/)
  syncCodeTodos(s, "src/a.cs", [], "a\n// TODO: old\n")
  assert.equal(s.items.length, 1)
})

await test("native todowrite mirror + subagent task mentions", () => {
  const s = emptyState("s")
  mirrorTodowrite(s, { todos: [{ content: "One", status: "completed" }, { content: "Two", status: "in_progress" }, { content: "Three", status: "pending" }] })
  assert.deepEqual(s.items.map((x) => x.status), ["done", "in_progress", "pending"])
  assert.deepEqual(mentionedTasks({ description: "T2 explore", prompt: "Do task T3 and T2" }), ["T2", "T3"])
})

await test("plugin: tools, persistence, reminder injection, subagent assignment, TODO scan, todowrite mirror, soft toggle", async () => {
  resetPluginToggleCache()
  const proj = path.join(dir, "proj")
  await (await import("node:fs/promises")).mkdir(proj, { recursive: true })
  const tools = []
  const hooks = {}
  await plugin.setup({
    options: {},
    location: { directory: proj },
    tool: { transform: async (fn) => fn({ add: (x) => tools.push(x) }), hook: async (n, fn) => (hooks["tool." + n] = fn) },
    session: { hook: async (n, fn) => (hooks["session." + n] = fn) },
  })
  const tool = (n) => tools.find((t) => t.name === n)
  assert.deepEqual(tools.map((t) => t.name).sort(), ["todo_list", "todo_set", "todo_update"])
  assert.ok(!tools.some((t) => /^todo(write|read)$/.test(t.name)))
  const ctx = { sessionID: "ses_1" }
  assert.match((await tool("todo_list").execute({}, ctx)).content, /No tasks yet/)
  await tool("todo_set").execute({ items: [{ content: "Find the WCF contract" }, { content: "Implement the fix" }, { content: "Build and test" }] }, ctx)
  const ev = { sessionID: "ses_1", system: [], messages: [], tools: { todo_set: {}, read: {} } }
  await hooks["session.context"](ev)
  assert.match(ev.system[0].text, /<todo-tracker done="0" total="3" open="3">/)
  // subagent call mentioning T1 -> in_progress + assignee
  await hooks["tool.execute.before"]({ sessionID: "ses_1", id: "c1", tool: "subagent", input: { agent: "explore", description: "T1 find contract", prompt: "..." } })
  assert.equal(loadState("ses_1").items[0].status, "in_progress")
  assert.equal(loadState("ses_1").items[0].assignee, "subagent:explore")
  const up = await tool("todo_update").execute({ updates: [{ id: "T1", status: "done" }, { id: "T2", status: "in_progress" }] }, ctx)
  assert.match(up.content, /Updated T1 → done, T2 → in_progress/)
  // TODO introduced by an edit
  await writeFile(path.join(proj, "a.ts"), "export const a = 1\n")
  await hooks["tool.execute.before"]({ sessionID: "ses_1", id: "e1", tool: "edit", input: { path: "a.ts" } })
  await writeFile(path.join(proj, "a.ts"), "export const a = 1 // FIXME: handle null\n")
  await hooks["tool.execute.after"]({ sessionID: "ses_1", id: "e1", tool: "edit", input: { path: "a.ts" }, status: "completed", result: {} })
  assert.match((await tool("todo_list").execute({}, ctx)).content, /Noticed in code[\s\S]*FIXME a\.ts:1 — handle null/)
  // persisted on disk
  assert.equal(JSON.parse(await readFile(stateFile("ses_1"), "utf8")).items.length, 4)
  // all done -> no reminder
  await tool("todo_update").execute({ updates: [{ id: "T2", status: "done" }, { id: "T3", status: "done" }] }, ctx)
  const ev2 = { sessionID: "ses_1", system: [], tools: {} }
  await hooks["session.context"](ev2)
  assert.equal(ev2.system.length, 0)
  // native todowrite mirrored
  await hooks["tool.execute.after"]({ sessionID: "ses_2", id: "w", tool: "todowrite", input: { todos: [{ content: "X", status: "in_progress" }] }, status: "completed", result: {} })
  assert.equal(loadState("ses_2").items[0].status, "in_progress")
  // soft toggle
  await writeFile(process.env.OPENCODE_PLUGINS_STATE, JSON.stringify({ version: 1, disabled: ["todo-tracker"] }))
  const ev3 = { sessionID: "ses_2", system: [], tools: { todo_set: {}, todo_update: {}, todo_list: {}, read: {} } }
  await hooks["session.context"](ev3)
  assert.deepEqual(Object.keys(ev3.tools), ["read"])
  assert.equal(ev3.system.length, 0)
  assert.match((await tool("todo_list").execute({}, ctx)).content, /disabled in the plugin manager/)
  await writeFile(process.env.OPENCODE_PLUGINS_STATE, JSON.stringify({ version: 1, disabled: [] }))
  resetPluginToggleCache()
})

await test("TUI: sidebar view model, /todos command, enter cycles status", async () => {
  const s = loadState("ses_1")
  const v = viewOf(s)
  assert.deepEqual([v.total, v.done, v.pct, v.code], [3, 3, 100, 1])
  assert.equal(v.items[0].icon, "✓")
  assert.equal(dialogOptions(s).at(-1).category, "Noticed in code (TODO/FIXME)")
  let layer
  const answers = ["T2", undefined]
  const ctx = {
    keymap: { layer: (f) => (layer = f()) },
    ui: { router: { current: () => ({ type: "session", sessionID: "ses_1" }) }, dialog: { select: async () => answers.shift(), clear() {}, alert: async () => {} }, toast: { show() {} }, slot: () => () => {} },
    storage: { memory: (k, o) => [o.initial, (fn) => fn(o.initial)] },
    theme: {},
  }
  const cleanup = await tui.setup(ctx)
  assert.equal(layer.commands[0].slash.name, "todos")
  await createTodosDialog(ctx).open()
  assert.equal(loadState("ses_1").items.find((x) => x.id === "T2").status, "pending") // done -> pending
  if (typeof cleanup === "function") cleanup()
})

await rm(dir, { recursive: true, force: true })
console.log(`\n${passed} passed (${runtime})`)
