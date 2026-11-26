// Self-contained tests. Run with `bun test.mjs` (the runtime OpenCode 2 uses) or `node test.mjs` (Node 22+).
// No dependencies, no network. Uses a temporary directory and a fake OpenCode 2 plugin context.
import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises"
import plugin, { DEFAULTS, MARK, EDIT_HINT, findCandidates, applyActions, pruneRequest, parseLineRange, expandLineRange, normalizePath, stableStringify, resetPluginToggleCache } from "./speed.js"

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

// --- message builders in OpenCode 2's provider-neutral shape (@opencode/ai Message) ---
class ToolMessage {
  constructor(f) {
    Object.assign(this, f)
  }
}
const user = (text) => ({ role: "user", content: [{ type: "text", text }] })
const call = (id, name, input) => ({ id: "a" + id, role: "assistant", content: [{ type: "tool-call", id, name, input }] })
const result = (id, name, value, type = "text") => new ToolMessage({ role: "tool", content: [{ type: "tool-result", id, name, result: { type, value } }] })
const big = (label, n = 5000) => (label + " ").repeat(Math.ceil(n / (label.length + 1))).slice(0, n)
const filler = (from, count) => {
  const out = []
  for (let i = from; i < from + count; i++) out.push(call("f" + i, "glob", { pattern: `*.${i}` }), result("f" + i, "glob", `file${i}.txt`))
  return out
}
const ids = (msgs) => msgs.flatMap((m) => m.content.map((p) => `${m.role}:${p.type}:${p.id ?? ""}`))
const textOf = (msgs, id) => msgs.flatMap((m) => m.content).find((p) => p.type === "tool-result" && p.id === id)?.result.value
const noBatch = { ...DEFAULTS, minBatchChars: 0 }

await test("dedup: older identical read is replaced, newest kept, structure unchanged", () => {
  const msgs = [user("go"), call("1", "read", { path: "a.ts" }), result("1", "read", big("A")), call("2", "read", { path: "a.ts" }), result("2", "read", big("A")), ...filler(0, 6)]
  const snapshot = JSON.stringify(msgs)
  const r = pruneRequest(msgs, new Map(), noBatch, "/p")
  assert.equal(JSON.stringify(msgs), snapshot, "input must not be mutated")
  assert.deepEqual(ids(r.messages), ids(msgs), "same parts, same ids, same order")
  assert.ok(textOf(r.messages, "1").startsWith(MARK))
  assert.equal(textOf(r.messages, "2"), big("A"))
  assert.ok(r.saved > 4500)
})

await test("dedup ignores key order in inputs and never touches the protected recent window", () => {
  assert.equal(stableStringify({ b: 1, a: { d: 2, c: 3 } }), stableStringify({ a: { c: 3, d: 2 }, b: 1 }))
  const msgs = [user("go"), call("1", "grep", { pattern: "x", path: "src" }), result("1", "grep", big("G")), call("2", "grep", { path: "src", pattern: "x" }), result("2", "grep", big("G"))]
  const r = pruneRequest(msgs, new Map(), noBatch, "/p") // only 2 results: both inside protectRecent (6)
  assert.equal(r.applied, 0)
  const r2 = pruneRequest(msgs, new Map(), { ...noBatch, protectRecent: 1 }, "/p")
  assert.ok(textOf(r2.messages, "1").startsWith(MARK))
})

await test("stale: a read before a later successful edit of the same file is replaced", () => {
  const msgs = [user("go"), call("1", "read", { path: "src/a.ts" }), result("1", "read", big("OLD")), call("2", "edit", { path: "/p/src/a.ts", oldString: "x", newString: "y" }), result("2", "edit", "Edited src/a.ts (1 replacement)"), call("3", "read", { path: "src/b.ts" }), result("3", "read", big("B")), ...filler(0, 6)]
  const r = pruneRequest(msgs, new Map(), noBatch, "/p")
  assert.match(textOf(r.messages, "1"), /modified later/)
  assert.equal(textOf(r.messages, "3"), big("B"), "other files untouched")
  // a failed edit does not make the read stale
  const failed = msgs.map((m) => (m.content[0].id === "2" && m.role === "tool" ? result("2", "edit", { error: { message: "not found" } }, "error") : m))
  assert.equal(textOf(pruneRequest(failed, new Map(), noBatch, "/p").messages, "1"), big("OLD"))
})

await test("errors: large inputs of failed calls are replaced, the error result is kept", () => {
  const msgs = [user("go"), call("1", "edit", { path: "a.ts", oldString: big("X", 3000), newString: "y" }), result("1", "edit", { error: { message: "Could not find oldString" } }, "error"), ...filler(0, 6)]
  const r = pruneRequest(msgs, new Map(), noBatch, "/p")
  const part = r.messages[1].content[0]
  assert.equal(part.id, "1")
  assert.equal(part.input.path, "a.ts")
  assert.equal(part.input.newString, "y")
  assert.ok(part.input.oldString.startsWith(MARK))
  assert.deepEqual(r.messages[2].content[0].result, msgs[2].content[0].result)
})

await test("trim: large older shell output keeps head and tail; read output is never trimmed", () => {
  const out = "HEAD\n" + big("noise", 20000) + "\nTAIL: 3 failed"
  const msgs = [user("go"), call("1", "shell", { command: "npm test" }), result("1", "shell", out), call("2", "read", { path: "x" }), result("2", "read", big("R", 20000)), ...filler(0, 6)]
  const r = pruneRequest(msgs, new Map(), noBatch, "/p")
  const t = textOf(r.messages, "1")
  assert.ok(t.startsWith("HEAD") && t.endsWith("TAIL: 3 failed") && t.includes(MARK))
  assert.ok(t.length < 5000)
  assert.equal(textOf(r.messages, "2").length, 20000)
})

await test("protected tools (skill, question, subagent) are never pruned", () => {
  const msgs = [user("go"), call("1", "skill", { id: "x" }), result("1", "skill", big("S", 20000)), call("2", "skill", { id: "x" }), result("2", "skill", big("S", 20000)), ...filler(0, 6)]
  assert.equal(pruneRequest(msgs, new Map(), noBatch, "/p").applied, 0)
})

await test("cache-aware batching: nothing below the threshold, then a monotonic, prefix-stable batch", () => {
  const state = new Map()
  const opts = { ...DEFAULTS, minBatchChars: 9000 }
  let msgs = [user("go"), call("1", "read", { path: "a" }), result("1", "read", big("A")), call("2", "read", { path: "a" }), result("2", "read", big("A")), ...filler(0, 6)]
  let r = pruneRequest(msgs, state, opts, "/p")
  assert.equal(r.applied, 0, "5000 chars pending < 9000")
  assert.equal(r.messages, msgs)
  msgs = [...msgs, call("3", "read", { path: "a" }), result("3", "read", big("A")), ...filler(10, 6)]
  r = pruneRequest(msgs, state, opts, "/p")
  assert.ok(r.batch && r.applied === 2)
  const first = JSON.stringify(r.messages)
  // next request: history grows; previously pruned prefix must stay byte-identical
  const more = [...msgs, call("4", "glob", { pattern: "*.md" }), result("4", "glob", "README.md")]
  const r2 = pruneRequest(more, state, opts, "/p")
  assert.ok(!r2.batch)
  assert.equal(JSON.stringify(r2.messages.slice(0, r.messages.length)), first)
})

await test("rebuilt messages keep their class and read-only metadata; unknown roles pass through", () => {
  const msgs = [user("go"), call("1", "read", { path: "a" }), result("1", "read", big("A")), call("2", "read", { path: "a" }), result("2", "read", big("A")), ...filler(0, 6)]
  msgs[2].metadata = { from: "prompt-hook" }
  const r = applyActions(msgs, findCandidates(msgs, DEFAULTS, "/p"))
  assert.ok(r.messages[2] instanceof ToolMessage)
  assert.deepEqual(r.messages[2].metadata, { from: "prompt-hook" })
  assert.equal(r.messages[0], msgs[0])
})

await test("line ranges: parse, replace, delete, uniqueness, CRLF, bounds", () => {
  assert.deepEqual(parseLineRange("lines:55-64"), { start: 55, end: 64 })
  assert.deepEqual(parseLineRange(" lines: 7 "), { start: 7, end: 7 })
  assert.equal(parseLineRange("55-64"), undefined, "plain numbers stay literal text")
  assert.equal(parseLineRange("lines:abc"), undefined)
  const apply = (content, range, text) => {
    const e = expandLineRange(content, range, text)
    const norm = content.replace(/\r\n/g, "\n")
    assert.equal(norm.split(e.oldString).length - 1, 1, "oldString must be unique")
    return norm.replace(e.oldString, e.newString)
  }
  const file = "a\nb\nc\nd\ne\n"
  assert.equal(apply(file, { start: 2, end: 3 }, "X"), "a\nX\nd\ne\n")
  assert.equal(apply(file, { start: 2, end: 3 }, ""), "a\nd\ne\n")
  assert.equal(apply(file, { start: 5, end: 5 }, ""), "a\nb\nc\nd\n")
  assert.equal(apply(file, { start: 1, end: 1 }, "Z1\nZ2"), "Z1\nZ2\nb\nc\nd\ne\n")
  const dup = "x\n}\ny\n}\nz\n"
  assert.equal(apply(dup, { start: 4, end: 4 }, "};"), "x\n}\ny\n};\nz\n", "duplicate line resolved with context")
  assert.equal(apply("a\r\nb\r\nc\r\n", { start: 2, end: 2 }, "B"), "a\nB\nc\n")
  assert.throws(() => expandLineRange(file, { start: 4, end: 9 }, "x"), /outside the file/)
})

await test("Windows paths are compared case-insensitively", () => {
  assert.equal(normalizePath("Src\\A.ts", "C:\\Users\\Patrick\\proj", "win32"), path.resolve("C:\\Users\\Patrick\\proj", "Src\\A.ts").toLowerCase())
  assert.equal(normalizePath("a.ts", "/home/p/proj", "linux"), path.resolve("/home/p/proj", "a.ts"))
})

// --- plugin with a fake OpenCode 2 context ---
const tmp = await mkdtemp(path.join(os.tmpdir(), "oc-speed-"))
function fakeContext(options) {
  const hooks = {}
  const ctx = {
    options,
    location: { directory: tmp },
    session: { hook: async (name, cb) => ((hooks["session." + name] ||= []).push(cb), { dispose: async () => {} }) },
    tool: { hook: async (name, cb) => ((hooks["tool." + name] ||= []).push(cb), { dispose: async () => {} }), transform: async () => ({ dispose: async () => {} }) },
  }
  const run = async (name, event) => {
    for (const cb of hooks[name] || []) await cb(event)
    return event
  }
  return { ctx, hooks, run }
}

await test("plugin: registers hooks, appends the edit hint once, prunes event.messages", async () => {
  const { ctx, hooks, run } = fakeContext({ minBatchChars: 0 })
  await plugin.setup(ctx)
  assert.ok(hooks["session.context"] && hooks["tool.execute.before"] && hooks["tool.execute.after"])
  const msgs = [user("go"), call("1", "read", { path: "a" }), result("1", "read", big("A")), call("2", "read", { path: "a" }), result("2", "read", big("A")), ...filler(0, 6)]
  const event = { sessionID: "s1", system: [], messages: msgs, tools: { edit: { description: "Edit a file.", input: {} } }, options: {} }
  await run("session.context", event)
  await run("session.context", event)
  assert.equal(event.tools.edit.description, "Edit a file." + EDIT_HINT)
  assert.ok(textOf(event.messages, "1").startsWith(MARK))
})

await test("plugin: line-range edit needs a fresh read, is rewritten after one, and is invalidated by edits", async () => {
  const { ctx, run } = fakeContext({})
  await plugin.setup(ctx)
  const file = path.join(tmp, "f.txt")
  await writeFile(file, "one\ntwo\nthree\nfour\n")
  const edit = (oldString, newString) => ({ tool: "edit", sessionID: "s2", input: { path: "f.txt", oldString, newString } })
  await assert.rejects(run("tool.execute.before", edit("lines:2", "TWO")), /changed since your last Read/)
  await run("tool.execute.after", { tool: "read", sessionID: "s2", status: "completed", input: { path: "f.txt" } })
  const e = await run("tool.execute.before", edit("lines:2-3", "TWO+THREE"))
  assert.equal(e.input.oldString, "two\nthree\n")
  assert.equal(e.input.newString, "TWO+THREE\n")
  await writeFile(file, "one\nTWO+THREE\nfour\n") // what the edit tool would do
  await run("tool.execute.after", { tool: "edit", sessionID: "s2", status: "completed", input: e.input })
  await assert.rejects(run("tool.execute.before", edit("lines:1", "x")), /changed since your last Read/)
  // exact-text edits are never touched
  const plain = await run("tool.execute.before", edit("four", "4"))
  assert.equal(plain.input.oldString, "four")
  // another session has its own read state
  await assert.rejects(run("tool.execute.before", { ...edit("lines:1", "x"), sessionID: "other" }), /last Read/)
  assert.equal(await readFile(file, "utf8"), "one\nTWO+THREE\nfour\n")
})

await test("plugin: enabled:false and OPENCODE_SPEED=off register nothing", async () => {
  const a = fakeContext({ enabled: false })
  await plugin.setup(a.ctx)
  assert.equal(Object.keys(a.hooks).length, 0)
  process.env.OPENCODE_SPEED = "off"
  const b = fakeContext({})
  await plugin.setup(b.ctx)
  delete process.env.OPENCODE_SPEED
  assert.equal(Object.keys(b.hooks).length, 0)
})

await test("plugin manager soft toggle: a disabled speed plugin leaves requests untouched", async () => {
  const stateFile = path.join(tmp, "plugins-state.json")
  process.env.OPENCODE_PLUGINS_STATE = stateFile
  resetPluginToggleCache()
  try {
    await writeFile(stateFile, JSON.stringify({ version: 1, disabled: ["speed"] }))
    const { ctx, run } = fakeContext({ minBatchChars: 0 })
    await plugin.setup(ctx)
    const msgs = [user("go"), call("1", "read", { path: "a" }), result("1", "read", big("A")), call("2", "read", { path: "a" }), result("2", "read", big("A")), ...filler(0, 6)]
    const event = { sessionID: "t1", system: [], messages: msgs, tools: { edit: { description: "Edit a file.", input: {} } }, options: {} }
    await run("session.context", event)
    assert.equal(event.tools.edit.description, "Edit a file.")
    assert.ok(!textOf(event.messages, "1").startsWith(MARK))
    await writeFile(stateFile, JSON.stringify({ version: 1, disabled: [] }))
    await run("session.context", event)
    assert.ok(textOf(event.messages, "1").startsWith(MARK))
  } finally {
    delete process.env.OPENCODE_PLUGINS_STATE
    resetPluginToggleCache()
  }
})

await rm(tmp, { recursive: true, force: true }).catch(() => {})
console.log(`\n${passed} tests passed on ${runtime}${process.exitCode ? ", some FAILED" : ""}`)
