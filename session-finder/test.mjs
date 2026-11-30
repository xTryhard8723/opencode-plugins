// Self-contained tests. Run with `bun test.mjs` or `node test.mjs` (Node 22+). No network, no OpenCode needed.
import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import { mkdtemp, writeFile } from "node:fs/promises"
import plugin, { defineTools, lastUserText, RECALL_HINT, resetPluginToggleCache } from "./server.js"
import tui, { dialogOptions, dialogSearch } from "./tui.js"
import { norm, terms, toMs, buildDoc, search, snippet, refreshIndex, loadIndex, summarize, parseFindArgs, searchMessages, RECALL_RE, DOC_VERSION, emptyIndex } from "./shared.js"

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
const dir = await mkdtemp(path.join(os.tmpdir(), "session-finder-"))
process.env.OPENCODE_SESSION_FINDER_DIR = path.join(dir, "index")
process.env.OPENCODE_PLUGINS_STATE = path.join(dir, "plugins-state.json")
process.env.OPENCODE_SESSION_FINDER_AUTO = "on"

// Message shapes as returned by OpenCode 2.4.2 (captured from ctx.session.context / client.message.list)
const NOW = Date.now()
const user = (id, text, t = NOW) => ({ id, type: "user", text, files: [], time: { created: t } })
const agent = (id, text, tools = [], t = NOW) => ({
  id,
  type: "assistant",
  time: { created: t },
  content: [...(text ? [{ type: "text", text }] : []), ...tools.map((input, i) => ({ type: "tool", id: `call_${i}`, name: "edit", state: { status: "completed", input } }))],
})
const sess = (id, title, directory, updated, extra = {}) => ({ id, title, projectID: extra.projectID || "p1", location: { directory }, time: { created: updated - 1000, updated }, ...extra })

const S1 = sess("ses_1", "Fix FileExplorer upload", "C:/work/myapp", NOW - 3 * 86400000)
const M1 = [
  user("m1", "Please fix the FileExplorer upload timeout in PROJ-123"),
  agent("m2", "The WCF binding had a 60 s sendTimeout; I raised it.", [{ filePath: "C:/work/myapp/src/FileExplorer/Service.cs" }]),
  user("m3", "Přidej taky test na přihlášení"),
  agent("m4", "Added LoginTests.cs and the suite passes."),
  { id: "m5", type: "synthetic", description: "session-finder: Docker", text: "<past-session id=\"ses_2\">docker compose raspi</past-session>", time: { created: NOW } },
]
const S2 = sess("ses_2", "Raspberry Pi docker", "/home/p/raspi", NOW - 86400000, { projectID: "p2" })
const M2 = [user("n1", "Set up docker compose for the raspi server"), { id: "n2", type: "compaction", summary: "Compose file with traefik and the upload service.", time: { created: NOW } }, agent("n3", "Done, containers are healthy.")]
const S3 = sess("ses_3", "explore", "/home/p/raspi", NOW, { parentID: "ses_2", projectID: "p2" })
const M3 = [user("o1", "find docker files")]

await test("normalising, terms, timestamps", () => {
  assert.equal(norm("Přihlášení ŽLUŤOUČKÝ"), "prihlaseni zlutoucky")
  assert.deepEqual(terms('where did we fix the "upload timeout" PROJ-123?'), ["fix", "upload timeout", "proj-123"])
  assert.equal(toMs(1700000000000), 1700000000000)
  assert.equal(toMs({ epochMillis: 42 }), 42)
  assert.equal(toMs("2026-01-02T03:04:05Z"), Date.parse("2026-01-02T03:04:05Z"))
  assert.equal(toMs(undefined), 0)
})

await test("buildDoc: text, files relative to the folder, compaction summary, own summaries skipped", () => {
  const d = buildDoc(S1, M1, "full")
  assert.equal(d.v, DOC_VERSION)
  assert.equal(d.first, "Please fix the FileExplorer upload timeout in PROJ-123")
  assert.deepEqual(d.files, ["src/FileExplorer/Service.cs"])
  assert.equal(d.user.length, 2) // the inserted <past-session> is not indexed
  assert.ok(!JSON.stringify(d).includes("docker"))
  assert.equal(d.lastAssistant, "Added LoginTests.cs and the suite passes.")
  const d2 = buildDoc(S2, M2, "context")
  assert.deepEqual(d2.summary, ["Compose file with traefik and the upload service."])
  assert.equal(d2.source, "context")
})

const index = () => ({ ...emptyIndex(), docs: { ses_1: buildDoc(S1, M1), ses_2: buildDoc(S2, M2), ses_3: buildDoc(S3, M3) } })

await test("search: AND semantics, diacritics, ranking, scopes, subagents, exclude", () => {
  const ix = index()
  assert.deepEqual(search(ix, "upload").map((r) => r.doc.id), ["ses_1", "ses_2"]) // title + first prompt beat a summary hit
  assert.deepEqual(search(ix, "upload wcf").map((r) => r.doc.id), ["ses_1"])
  assert.deepEqual(search(ix, "prihlaseni").map((r) => r.doc.id), ["ses_1"])
  assert.deepEqual(search(ix, "service.cs").map((r) => r.doc.id), ["ses_1"])
  assert.deepEqual(search(ix, "nothing-like-this").length, 0)
  assert.deepEqual(search(ix, "docker").map((r) => r.doc.id), ["ses_2"])
  assert.deepEqual(search(ix, "docker", { includeSubagents: true }).map((r) => r.doc.id).sort(), ["ses_2", "ses_3"])
  assert.deepEqual(search(ix, "upload", { scope: "project", projectID: "p2" }).map((r) => r.doc.id), ["ses_2"])
  assert.deepEqual(search(ix, "upload", { exclude: ["ses_1"] }).map((r) => r.doc.id), ["ses_2"])
  assert.deepEqual(search(ix, "").map((r) => r.doc.id), ["ses_2", "ses_1"]) // newest first
  const s = snippet(ix.docs.ses_1, terms("sendTimeout"))
  assert.equal(s.field, "agent")
  assert.match(s.text, /60 s sendTimeout/)
})

await test("summary is short and says when only the post-compaction part was read", () => {
  const t = summarize(buildDoc(S1, M1))
  assert.match(t, /^<past-session id="ses_1">/)
  assert.match(t, /Files touched: src\/FileExplorer\/Service\.cs/)
  assert.match(t, /Later requests:\n- Přidej taky test/)
  assert.ok(t.length < 2500)
  assert.match(summarize(buildDoc(S2, M2, "context")), /Only the part after the last compaction/)
})

await test("refreshIndex: paging, incremental, deleted sessions, full beats context, doc version rebuild", async () => {
  const sessions = [S3, S2, S1]
  const reads = []
  const src = (source) => ({
    source,
    listPage: async (cursor) => (cursor ? { data: sessions.slice(2), cursor: {} } : { data: sessions.slice(0, 2), cursor: { next: "c2" } }),
    readMessages: async (info) => {
      reads.push(info.id)
      return { ses_1: M1, ses_2: M2, ses_3: M3 }[info.id]
    },
  })
  let r = await refreshIndex(src("context"))
  assert.equal(r.refreshed, 3)
  assert.equal(loadIndex().docs.ses_1.source, "context")
  reads.length = 0
  r = await refreshIndex(src("context"))
  assert.equal(r.refreshed, 0)
  assert.deepEqual(reads, [])
  r = await refreshIndex(src("full")) // the TUI upgrades context docs to full ones
  assert.equal(r.refreshed, 3)
  assert.equal(loadIndex().docs.ses_1.source, "full")
  S1.time.updated += 5 // changed session is re-read, the rest is not
  reads.length = 0
  await refreshIndex(src("context"))
  assert.deepEqual(reads, ["ses_1"])
  const raw = loadIndex()
  raw.docs.ses_2.v = 1 // old document format
  await writeFile(path.join(dir, "index", "index.json"), JSON.stringify(raw))
  reads.length = 0
  await refreshIndex(src("full"))
  assert.deepEqual(reads.sort(), ["ses_1", "ses_2"])
  sessions.splice(0, 1) // ses_3 deleted
  r = await refreshIndex(src("full"))
  assert.equal(r.removed, 1)
  assert.equal(loadIndex().docs.ses_3, undefined)
})

await test("/find arguments and current-session message search", () => {
  assert.deepEqual(parseFindArgs(""), { scope: "all", query: "", explicit: false, empty: true })
  assert.deepEqual(parseFindArgs("upload bug"), { scope: "all", query: "upload bug", explicit: false, empty: false })
  assert.deepEqual(parseFindArgs("--current upload"), { scope: "current", query: "upload", explicit: true, empty: false })
  assert.deepEqual(parseFindArgs("--all"), { scope: "all", query: "", explicit: true, empty: false })
  const hits = searchMessages(M1, "timeout")
  assert.deepEqual(hits.map((h) => h.id), ["m1", "m2"]) // your message ranks above the agent's
  assert.equal(hits[0].role, "you")
  assert.deepEqual(searchMessages(M1, "").map((h) => h.id), ["m4", "m3", "m2", "m1"]) // newest first, own summary skipped
})

await test("recall hint regex (English and Czech, diacritics ignored)", () => {
  assert.ok(RECALL_RE.test(norm("Where did we fix the upload last time?")))
  assert.ok(RECALL_RE.test(norm("Jak jsme to řešili minule?")))
  assert.ok(RECALL_RE.test(norm("kde jsem řešil ten timeout")))
  assert.ok(!RECALL_RE.test(norm("Fix the upload timeout")))
  assert.equal(lastUserText([{ role: "user", content: [{ type: "text", text: "a" }] }, { role: "assistant", content: "b" }, { role: "user", content: "minule" }]), "minule")
})

// --- server plugin with a fake OpenCode 2.4.2 context -----------------------------------------------------------
function fakeServerCtx() {
  const all = { ses_1: [S1, M1], ses_2: [S2, M2], ses_3: [S3, M3], ses_now: [sess("ses_now", "current", "C:/work/myapp", NOW + 1), [user("x1", "where did we fix the upload last time?"), agent("x2", "Let me search the upload history.")]] }
  const hooks = {}
  const tools = []
  return {
    hooks,
    tools,
    ctx: {
      options: {},
      location: { directory: "C:/work/myapp", project: { id: "p1" } },
      tool: { transform: async (fn) => fn({ add: (t) => tools.push(t) }) },
      session: {
        hook: async (name, fn) => (hooks[name] = fn),
        list: async () => ({ data: Object.values(all).map(([s]) => s), cursor: {} }),
        context: async ({ sessionID }) => all[sessionID][1],
        get: async ({ sessionID }) => all[sessionID][0],
      },
    },
  }
}

await test("server plugin: tools, scopes all/current/project, summary, recall hint, soft toggle", async () => {
  process.env.OPENCODE_SESSION_FINDER_DIR = path.join(dir, "index-server")
  const { ctx, hooks, tools } = fakeServerCtx()
  const cleanup = await plugin.setup(ctx)
  assert.deepEqual(tools.map((t) => t.name), ["session_search", "session_summary"])
  const run = (name, input) => tools.find((t) => t.name === name).execute(input, { sessionID: "ses_now" })
  let out = (await run("session_search", { query: "upload" })).content
  assert.match(out, /1\. Fix FileExplorer upload  \[ses_1\]/)
  assert.ok(!out.includes("ses_now")) // the calling session is excluded
  out = (await run("session_search", { query: "upload", scope: "project" })).content
  assert.ok(out.includes("ses_1") && !out.includes("ses_2"))
  out = (await run("session_search", { query: "upload history", scope: "current" })).content
  assert.match(out, /agent: Let me search the upload history/)
  out = (await run("session_summary", { sessionID: "ses_2" })).content
  assert.match(out, /Compaction summary: Compose file/)
  const ev = { sessionID: "ses_now", system: [], tools: { session_search: {}, session_summary: {} }, messages: [{ role: "user", content: "jak jsme to řešili minule?" }] }
  await hooks.context(ev)
  assert.equal(ev.system[0].text, RECALL_HINT)
  const ev2 = { sessionID: "ses_now", system: [], tools: {}, messages: [{ role: "user", content: "fix the bug" }] }
  await hooks.context(ev2)
  assert.equal(ev2.system.length, 0)
  assert.equal(typeof hooks["experimental.idle"], "function")
  await writeFile(process.env.OPENCODE_PLUGINS_STATE, JSON.stringify({ version: 1, disabled: ["session-finder"] }))
  resetPluginToggleCache()
  const ev3 = { system: [], tools: { session_search: {}, session_summary: {}, other: {} }, messages: [] }
  await hooks.context(ev3)
  assert.deepEqual(Object.keys(ev3.tools), ["other"])
  assert.match((await run("session_search", { query: "x" })).content, /disabled/)
  await writeFile(process.env.OPENCODE_PLUGINS_STATE, JSON.stringify({ version: 1, disabled: [] }))
  resetPluginToggleCache()
  cleanup?.()
})

// --- TUI plugin with a fake TUI context ------------------------------------------------------------------------
function fakeTuiCtx({ route = { type: "session", sessionID: "ses_now" }, selects = [], prompts = [] } = {}) {
  const calls = { navigate: [], synthetic: [], alerts: [], selects: [], toasts: [], prompts: [] }
  const all = { ses_1: [S1, M1], ses_2: [S2, M2], ses_now: [sess("ses_now", "current", "C:/work/myapp", NOW + 1), [user("x1", "check the upload again"), agent("x2", "Upload works now.")]] }
  let layer
  const ctx = {
    keymap: { layer: (f) => (layer = f()) },
    ui: {
      router: { current: () => route, navigate: (d) => calls.navigate.push(d) },
      tabs: { enabled: () => false, focus: () => false },
      toast: { show: (t) => calls.toasts.push(t) },
      dialog: {
        set: () => {},
        clear: () => {},
        alert: async (a) => calls.alerts.push(a),
        prompt: async (p) => (calls.prompts.push(p), prompts.shift()),
        select: async (o) => {
          calls.selects.push(o)
          const next = selects.shift()
          return typeof next === "function" ? next(o) : next
        },
      },
    },
    client: {
      session: {
        list: async () => ({ data: Object.values(all).map(([s]) => s), cursor: {} }),
        context: async ({ sessionID }) => all[sessionID][1],
        synthetic: async (i) => calls.synthetic.push(i),
      },
      message: { list: async ({ sessionID }) => ({ data: all[sessionID][1], cursor: {} }) },
    },
  }
  return { ctx, calls, command: () => layer.commands[0] }
}

await test("tui: one slash command /find with arguments, no aliases", async () => {
  const { ctx, command } = fakeTuiCtx()
  const cleanup = await tui.setup(ctx)
  assert.equal(command().slash.name, "find")
  assert.equal(command().slash.arguments, true)
  assert.equal(command().slash.aliases, undefined)
  cleanup?.()
})

const runFind = async (f, input) => {
  const cleanup = await tui.setup(f.ctx)
  f.command().run(input)
  await new Promise((r) => setTimeout(r, 50))
  cleanup?.()
}

await test("tui: /find <words> searches all sessions and enter opens the pick", async () => {
  process.env.OPENCODE_SESSION_FINDER_DIR = path.join(dir, "index-tui")
  const f = fakeTuiCtx({ selects: [(o) => o.options[0].value] })
  await runFind(f, "upload")
  const sel = f.calls.selects[0]
  assert.equal(sel.title, 'Sessions matching "upload" (2)')
  assert.deepEqual(sel.options.slice(0, 2).map((o) => o.value), ["ses_1", "ses_2"])
  assert.ok(!sel.options.some((o) => o.value === "ses_now"))
  assert.deepEqual(f.calls.navigate, [{ type: "session", sessionID: "ses_1" }])
  assert.equal(loadIndex().docs.ses_1.source, "full") // TUI indexes the whole history
  // typing in the dialog runs a new full-text search
  const filter = sel.search
  assert.deepEqual(filter("prihlaseni", sel.options).map((o) => o.value), ["ses_1"])
  assert.deepEqual(filter("", sel.options).map((o) => o.value), ["ses_1", "ses_2"])
})

await test("tui: ctrl+y adds the summary to the current session (steer, no model start)", async () => {
  const f = fakeTuiCtx({ selects: [(o) => (o.actions[0].onTrigger("ses_2"), undefined)] })
  await runFind(f, "--all docker")
  assert.equal(f.calls.synthetic.length, 1)
  const s = f.calls.synthetic[0]
  assert.equal(s.sessionID, "ses_now")
  assert.equal(s.delivery, "steer")
  assert.equal(s.resume, false)
  assert.match(s.text, /<past-session id="ses_2">/)
  assert.equal(f.calls.navigate.length, 0)
})

await test("tui: /find --current lists matching messages of the open session", async () => {
  const f = fakeTuiCtx({ selects: [(o) => o.options[0].value] })
  await runFind(f, "--current upload")
  assert.deepEqual(f.calls.selects[0].options.map((o) => o.title), ["you", "agent"])
  assert.match(f.calls.alerts[0].message, /check the upload again/)
})

await test("tui: bare /find asks for scope then words; current scope needs an open session", async () => {
  const f = fakeTuiCtx({ selects: ["current", (o) => undefined], prompts: ["works"] })
  await runFind(f, "")
  assert.deepEqual(f.calls.selects[0].options.map((o) => o.value), ["all", "current"])
  assert.equal(f.calls.prompts.length, 1)
  assert.deepEqual(f.calls.selects[1].options.map((o) => o.title), ["agent"])
  const home = fakeTuiCtx({ route: { type: "home" } })
  await runFind(home, "--current x")
  assert.match(home.calls.alerts[0].message, /Open a session first/)
})

await test("dialog options: matches first with snippets, then the rest", () => {
  const { options, matched } = dialogOptions(index(), "wcf")
  assert.equal(matched, 1)
  assert.equal(options[0].value, "ses_1")
  assert.match(options[0].description, /^agent: .*WCF binding/)
  assert.equal(options.length, 2) // subagent session not listed
  assert.deepEqual(dialogSearch(index(), "wcf", 1)("", options).map((o) => o.value), ["ses_1"])
})

console.log(`\n${passed} passed (${runtime})`)
