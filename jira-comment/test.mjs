// Self-contained tests. Run with `bun test.mjs` or `node test.mjs` (Node 22+). No network: Jira HTTP is mocked.
import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { mkdtemp, writeFile, mkdir, rm } from "node:fs/promises"
import { existsSync, readFileSync } from "node:fs"
import plugin, { defineTools, evaluateHook } from "./server.js"
import tui, { createJiraCommand, jiraServers, previewMessage } from "./tui.js"
import {
  normalizeTicket, ticketFromBranch, ticketFromSubject, stripTicketPrefix, parseArgs, formatShortstat, buildModel, renderMarkdown, DEFAULT_TEMPLATE,
  toADF, toWiki, restConfig, postComment, createApproval, readApproval, consumeApproval, gitInfo, buildDraft, jiraMcpTools, chooseTransport, mcpInstruction, APPROVAL_TTL_MS,
} from "./shared.js"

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

const dir = await mkdtemp(path.join(os.tmpdir(), "jira-comment-"))
const TODO_DIR = path.join(dir, "todos")
const baseEnv = {
  OPENCODE_TODO_DIR: TODO_DIR,
  OPENCODE_JIRA_DIR: path.join(dir, "data"),
  OPENCODE_CONFIG_DIR: path.join(dir, "config"),
  OPENCODE_PLUGINS_STATE: path.join(dir, "plugins-state.json"),
}
Object.assign(process.env, baseEnv)
for (const k of ["JIRA_BASE_URL", "JIRA_URL", "JIRA_EMAIL", "JIRA_USERNAME", "JIRA_API_TOKEN", "JIRA_PAT", "JIRA_API_VERSION", "OPENCODE_JIRA_TRANSPORT", "OPENCODE_JIRA_TEMPLATE"]) delete process.env[k]
const cloudEnv = { ...baseEnv, JIRA_BASE_URL: "https://example.atlassian.net/", JIRA_EMAIL: "dev@example.com", JIRA_API_TOKEN: "tok123" }
const serverEnv = { ...baseEnv, JIRA_BASE_URL: "https://jira.example.com", JIRA_API_TOKEN: "pat456" }

/** fetch mock: records calls, answers with the given status/body. */
function mockFetch(status = 201, body = { id: "10042", self: "x" }) {
  const calls = []
  const fn = async (url, init) => {
    calls.push({ url, init, body: init?.body ? JSON.parse(init.body) : undefined })
    return { ok: status >= 200 && status < 300, status, statusText: "X", text: async () => (typeof body === "string" ? body : JSON.stringify(body)) }
  }
  fn.calls = calls
  return fn
}

// a real git repo: main with one commit, branch pkr/PROJ-123 with two ticket commits + an uncommitted change
const repo = path.join(dir, "repo")
await mkdir(repo)
const g = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e" } })
g("init", "-q", "-b", "main")
await writeFile(path.join(repo, "a.txt"), "one\n")
g("add", ".")
g("commit", "-q", "-m", "init")
g("checkout", "-q", "-b", "pkr/PROJ-123")
await writeFile(path.join(repo, "b.cs"), "class B {}\nclass C {}\n")
g("add", ".")
g("commit", "-q", "-m", "PROJ-123 | add order validation")
await writeFile(path.join(repo, "a.txt"), "one\ntwo\n")
g("commit", "-q", "-am", "PROJ-123 | fix save of orders")
await writeFile(path.join(repo, "a.txt"), "one\ntwo\nthree\n")

const SID = "ses_test1"
await mkdir(TODO_DIR, { recursive: true })
await writeFile(
  path.join(TODO_DIR, `${SID}.json`),
  JSON.stringify({
    version: 1,
    sessionID: SID,
    items: [
      { id: "T1", content: "Explore the order service", status: "done" },
      { id: "T2", content: "Implement validation", status: "done" },
      { id: "T3", content: "Write unit tests", status: "in_progress" },
      { id: "T4", content: "Update API docs", status: "pending" },
      { id: "T5", content: "Old approach", status: "cancelled" },
      { id: "C1", content: "TODO: handle null", status: "pending", source: "code", file: "b.cs" },
    ],
  }),
)

await test("ticket detection: branch, commit subject, args", () => {
  assert.equal(ticketFromBranch("pkr/PROJ-123"), "PROJ-123")
  assert.equal(ticketFromBranch("feature/proj-123-fix-login"), "PROJ-123")
  assert.equal(ticketFromBranch("PROJ-77_short"), "PROJ-77")
  assert.equal(ticketFromBranch("main"), undefined)
  assert.equal(ticketFromBranch("release/2-4"), undefined)
  assert.equal(ticketFromSubject("PROJ-123 | add x"), "PROJ-123")
  assert.equal(ticketFromSubject("[proj-9]: y"), "PROJ-9")
  assert.equal(ticketFromSubject("fix utf-8 handling"), undefined)
  assert.equal(stripTicketPrefix("PROJ-123 | add x", "PROJ-123"), "add x")
  assert.equal(stripTicketPrefix("OTHER-1 | add x", "PROJ-123"), "OTHER-1 | add x")
  assert.equal(normalizeTicket(" proj-5 "), "PROJ-5")
  assert.equal(normalizeTicket("hello"), undefined)
  assert.deepEqual(parseArgs("proj-123 waiting for review"), { ticket: "PROJ-123", note: "waiting for review" })
  assert.deepEqual(parseArgs("just a note"), { ticket: undefined, note: "just a note" })
  assert.deepEqual(parseArgs(""), { ticket: undefined, note: "" })
})

await test("shortstat formatting", () => {
  assert.equal(formatShortstat(" 4 files changed, 120 insertions(+), 30 deletions(-)"), "4 files changed, +120 / -30")
  assert.equal(formatShortstat(" 1 file changed, 2 insertions(+)"), "1 file changed, +2 / -0")
  assert.equal(formatShortstat(""), "")
})

await test("model + Markdown: done / remaining / commits / notes, empty sections dropped", () => {
  const todos = [
    { content: "A", status: "done" },
    { content: "B", status: "in_progress" },
    { content: "C", status: "pending" },
    { content: "D", status: "cancelled" },
  ]
  const m = buildModel({ ticket: "PROJ-123", todos, git: { branch: "pkr/PROJ-123", commits: [{ hash: "abc1234", subject: "PROJ-123 | add x" }], shortstat: " 2 files changed, 5 insertions(+), 1 deletion(-)" }, extra: { notes: ["needs review"] } })
  assert.deepEqual(m.done, ["A"])
  assert.deepEqual(m.remaining, ["B (in progress)", "C"])
  assert.deepEqual(m.progress, { done: 1, total: 3, pct: 33 })
  const md = renderMarkdown(m)
  assert.match(md, /^\*\*Progress update · 1\/3 done \(33 %\)\*\*\nBranch: `pkr\/PROJ-123`/)
  assert.match(md, /\*\*Done\*\*\n- A\n/)
  assert.match(md, /\*\*Not done \/ remaining\*\*\n- B \(in progress\)\n- C/)
  assert.match(md, /- `abc1234` add x\nChanges: 2 files changed, \+5 \/ -1/)
  assert.match(md, /\*\*Notes\*\*\n- needs review\n- Dropped: D/)
  // nothing but commits: commits become "Done", empty Notes heading disappears
  const m2 = buildModel({ ticket: "PROJ-1", todos: [], git: { commits: [{ hash: "h1", subject: "PROJ-1 | did it" }] } })
  const md2 = renderMarkdown(m2)
  assert.match(md2, /\*\*Done\*\*\n- did it/)
  assert.doesNotMatch(md2, /\*\*Notes\*\*/)
  assert.match(md2, /^\*\*Progress update · 1\/1 done \(100 %\)\*\*/)
})

await test("custom template file with placeholders", async () => {
  const t = path.join(dir, "tpl.md")
  await writeFile(t, "[{{ticket}}] {{progress}}\n\nHotovo:\n{{done}}\n\nZbývá:\n{{remaining}}\n\n{{unknown}}\n")
  const env = { ...baseEnv, OPENCODE_JIRA_TEMPLATE: t }
  const d = buildDraft({ sessionID: SID, cwd: repo, env })
  assert.match(d.markdown, /^\[PROJ-123\] 2\/4 \(50 %\)/)
  assert.match(d.markdown, /Hotovo:\n- Explore the order service\n- Implement validation/)
  assert.match(d.markdown, /\{\{unknown\}\}/)
  assert.ok(DEFAULT_TEMPLATE.includes("{{done}}"))
})

await test("ADF (Cloud v3) and wiki markup (Server/DC v2)", () => {
  const md = "**Progress update**\nBranch: `pkr/PROJ-1`\n\n**Done**\n- A `x`\n- B\n\nplain"
  const adf = toADF(md)
  assert.equal(adf.type, "doc")
  assert.equal(adf.version, 1)
  assert.deepEqual(adf.content[0], { type: "paragraph", content: [{ type: "text", text: "Progress update", marks: [{ type: "strong" }] }] })
  assert.deepEqual(adf.content[1].content[1], { type: "text", text: "pkr/PROJ-1", marks: [{ type: "code" }] })
  assert.equal(adf.content[3].type, "bulletList")
  assert.equal(adf.content[3].content.length, 2)
  assert.equal(adf.content[3].content[0].content[0].content[1].marks[0].type, "code")
  assert.equal(adf.content[4].content[0].text, "plain")
  assert.ok(adf.content.every((n) => n.type !== "paragraph" || n.content.every((t) => t.text.length > 0)))
  assert.equal(toWiki(md), "*Progress update*\nBranch: {{pkr/PROJ-1}}\n\n*Done*\n* A {{x}}\n* B\n\nplain")
})

await test("REST config: Cloud vs Server/DC, auth, missing vars", () => {
  const c = restConfig(cloudEnv)
  assert.equal(c.ok, true)
  assert.equal(c.version, "3")
  assert.equal(c.baseUrl, "https://example.atlassian.net")
  assert.equal(c.auth, `Basic ${Buffer.from("dev@example.com:tok123").toString("base64")}`)
  const s = restConfig(serverEnv)
  assert.equal(s.version, "2")
  assert.equal(s.auth, "Bearer pat456")
  assert.equal(restConfig({ ...serverEnv, JIRA_API_VERSION: "3" }).version, "3")
  assert.deepEqual(restConfig(baseEnv).missing, ["JIRA_BASE_URL", "JIRA_API_TOKEN"])
  assert.deepEqual(restConfig({ ...baseEnv, JIRA_BASE_URL: "https://x.atlassian.net", JIRA_API_TOKEN: "t" }).missing, ["JIRA_EMAIL"])
})

await test("postComment: v3 ADF, v2 wiki, errors, never without config", async () => {
  let f = mockFetch(201, { id: "10042" })
  let r = await postComment({ ticket: "proj-123", markdown: "**Done**\n- A", env: cloudEnv, fetchImpl: f })
  assert.equal(r.ok, true)
  assert.equal(r.url, "https://example.atlassian.net/browse/PROJ-123?focusedCommentId=10042")
  assert.equal(f.calls[0].url, "https://example.atlassian.net/rest/api/3/issue/PROJ-123/comment")
  assert.equal(f.calls[0].init.method, "POST")
  assert.match(f.calls[0].init.headers.Authorization, /^Basic /)
  assert.equal(f.calls[0].body.body.type, "doc")

  f = mockFetch(201, { id: "7" })
  r = await postComment({ ticket: "PROJ-123", markdown: "**Done**\n- A", env: serverEnv, fetchImpl: f })
  assert.equal(f.calls[0].url, "https://jira.example.com/rest/api/2/issue/PROJ-123/comment")
  assert.equal(f.calls[0].init.headers.Authorization, "Bearer pat456")
  assert.equal(f.calls[0].body.body, "*Done*\n* A")

  f = mockFetch(401, { errorMessages: ["Unauthorized"] })
  r = await postComment({ ticket: "PROJ-123", markdown: "x", env: cloudEnv, fetchImpl: f })
  assert.equal(r.ok, false)
  assert.match(r.error, /HTTP 401: Unauthorized .*JIRA_API_TOKEN/)

  f = mockFetch(404, "<html>nope</html>")
  r = await postComment({ ticket: "PROJ-123", markdown: "x", env: cloudEnv, fetchImpl: f })
  assert.match(r.error, /HTTP 404.*unknown issue/)

  f = mockFetch()
  r = await postComment({ ticket: "PROJ-123", markdown: "x", env: baseEnv, fetchImpl: f })
  assert.equal(r.ok, false)
  assert.match(r.error, /not configured: set JIRA_BASE_URL, JIRA_API_TOKEN/)
  assert.equal(f.calls.length, 0)
  r = await postComment({ ticket: "nope", markdown: "x", env: cloudEnv, fetchImpl: f })
  assert.equal(f.calls.length, 0)

  const hang = (url, init) => new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" }))))
  r = await postComment({ ticket: "PROJ-123", markdown: "x", env: cloudEnv, fetchImpl: hang, timeoutMs: 50 })
  assert.match(r.error, /timed out/)
  const boom = async () => {
    throw new Error("getaddrinfo ENOTFOUND")
  }
  r = await postComment({ ticket: "PROJ-123", markdown: "x", env: cloudEnv, fetchImpl: boom })
  assert.match(r.error, /ENOTFOUND/)
})

await test("git: base detection, ticket commits, diff stat, uncommitted", () => {
  const draft = buildDraft({ sessionID: SID, cwd: repo, env: baseEnv })
  assert.equal(draft.ticket, "PROJ-123")
  assert.equal(draft.git.branch, "pkr/PROJ-123")
  assert.equal(draft.git.base, "main")
  assert.deepEqual(draft.git.commits.map((c) => c.subject), ["PROJ-123 | fix save of orders", "PROJ-123 | add order validation"])
  assert.match(draft.markdown, /- `[0-9a-f]{7,}` fix save of orders/)
  assert.match(draft.markdown, /Changes: 2 files changed, \+3 \/ -0/)
  assert.match(draft.markdown, /Uncommitted changes: 1 file changed, \+1 \/ -0/)
  assert.match(draft.markdown, /Write unit tests \(in progress\)/)
  assert.match(draft.markdown, /Dropped: Old approach/)
  assert.match(draft.markdown, /1 TODO\/FIXME left in code \(e\.g\. b\.cs\)/)
  assert.equal(draft.error, undefined)
  // not a repo, no tasks, no ticket
  const none = buildDraft({ sessionID: "nobody", cwd: dir, env: baseEnv })
  assert.equal(none.ticket, undefined)
  assert.match(none.error, /No Jira ticket found/)
  const empty = buildDraft({ sessionID: "nobody", cwd: dir, ticket: "PROJ-9", env: baseEnv })
  assert.match(empty.error, /Nothing to report yet/)
  // injected runner: on main itself there is no base -> ticket commits from history
  const fake = (...a) => ({ "rev-parse --is-inside-work-tree": "true", "rev-parse --abbrev-ref HEAD": "main", "diff --shortstat HEAD": "" })[a.join(" ")] ?? (a[0] === "log" ? "aaa\tPROJ-5 | one\nbbb\tOTHER-1 | two" : undefined)
  const gi = gitInfo(fake, { ticket: "PROJ-5" })
  assert.equal(gi.base, undefined)
  assert.deepEqual(gi.commits, [{ hash: "aaa", subject: "PROJ-5 | one" }])
})

await test("approvals: one shot, expiry, tamper and id checks", () => {
  const id = createApproval({ ticket: "PROJ-123", markdown: "hello", sessionID: SID }, baseEnv)
  assert.match(id, /^jc_[0-9a-f]{12}$/)
  assert.equal(readApproval(id, baseEnv).approval.markdown, "hello")
  assert.match(readApproval(id, baseEnv, Date.now() + APPROVAL_TTL_MS + 1000).error, /expired/)
  assert.match(readApproval("../../etc/passwd", baseEnv).error, /unknown/)
  const file = path.join(baseEnv.OPENCODE_JIRA_DIR, "approvals", `${id}.json`)
  const a = JSON.parse(readFileSync(file, "utf8"))
  execFileSync(process.execPath, ["-e", `require("fs").writeFileSync(${JSON.stringify(file)}, JSON.stringify({...${JSON.stringify(a)}, markdown: "changed"}))`])
  assert.match(readApproval(id, baseEnv).error, /modified/)
  consumeApproval(id, baseEnv)
  assert.match(readApproval(id, baseEnv).error, /already used/)
})

await test("transport choice, MCP tool detection, agent instruction", () => {
  assert.deepEqual(jiraMcpTools([{ id: "jira_add_comment" }, { id: "atlassian.addCommentToJiraIssue" }, { id: "jira_comment" }, { id: "jira_get_issue" }, { id: "bash" }]), ["jira_add_comment", "atlassian.addCommentToJiraIssue"])
  assert.equal(chooseTransport({ env: baseEnv }), "mcp")
  assert.equal(chooseTransport({ env: cloudEnv }), "rest")
  assert.equal(chooseTransport({ env: cloudEnv, mcpTools: ["jira_add_comment"] }), "mcp")
  assert.equal(chooseTransport({ env: { ...cloudEnv, OPENCODE_JIRA_TRANSPORT: "rest" }, mcpTools: ["x"] }), "rest")
  assert.equal(chooseTransport({ env: baseEnv, wanted: "rest" }), "mcp")
  const text = mcpInstruction({ ticket: "PROJ-123", markdown: "**Done**\n- A\n", approvalID: "jc_000000000000", mcpTools: ["jira_add_comment"], restOk: true })
  assert.match(text, /already reviewed and approved this exact text/)
  assert.match(text, /found: jira_add_comment/)
  assert.match(text, /"approval_id":"jc_000000000000"/)
  assert.match(text, /<jira-comment>\n\*\*Done\*\*\n- A\n<\/jira-comment>/)
  assert.doesNotMatch(mcpInstruction({ ticket: "PROJ-1", markdown: "x", approvalID: "jc_1", restOk: false }), /approval_id/)
})

await test("permission evaluate hook: forces ask, keeps deny, shows the comment", () => {
  const e = { action: "jira_comment.post", resources: ["PROJ-123"], effect: "allow", metadata: { comment: "**Done**\n- A" } }
  evaluateHook(e)
  assert.equal(e.effect, "ask")
  assert.match(e.message, /^Post this comment to PROJ-123\?\n\n\*\*Done\*\*/)
  const d = { action: "jira_comment.post", resources: ["PROJ-1"], effect: "deny" }
  evaluateHook(d)
  assert.equal(d.effect, "deny")
  const other = { action: "bash", effect: "allow" }
  evaluateHook(other)
  assert.equal(other.effect, "allow")
})

const ctxOf = (over = {}) => ({ sessionID: SID, agent: "build", messageID: "msg_1", id: "call_1", ...over })

await test("tool: preview never posts; post asks first; rejection and missing assert never post", async () => {
  const realFetch = globalThis.fetch
  const f = mockFetch(201, { id: "55" })
  globalThis.fetch = f
  try {
    const asserts = []
    let [tool] = defineTools({ env: cloudEnv, cwd: () => repo, assert: async (i) => void asserts.push(i) })
    let r = await tool.execute({}, ctxOf())
    assert.match(r.content, /NOT posted/)
    assert.match(r.content, /\*\*Done\*\*/)
    assert.match(r.content, /posting: Jira REST v3/)
    assert.equal(f.calls.length, 0)
    assert.equal(asserts.length, 0)

    r = await tool.execute({ action: "post", notes: ["from the agent"] }, ctxOf())
    assert.equal(asserts.length, 1)
    assert.equal(asserts[0].action, "jira_comment.post")
    assert.deepEqual(asserts[0].resources, ["PROJ-123"])
    assert.deepEqual(asserts[0].source, { type: "tool", messageID: "msg_1", id: "call_1" })
    assert.match(asserts[0].metadata.comment, /from the agent/)
    assert.equal(f.calls.length, 1)
    assert.match(r.content, /^Posted to PROJ-123: https:\/\/example\.atlassian\.net\/browse\/PROJ-123\?focusedCommentId=55/)
    assert.ok(existsSync(path.join(baseEnv.OPENCODE_JIRA_DIR, "posted.jsonl")))

    ;[tool] = defineTools({ env: cloudEnv, cwd: () => repo, assert: async () => { throw Object.assign(new Error("rejected: wrong ticket"), { _tag: "Tool.Error" }) } })
    r = await tool.execute({ action: "post" }, ctxOf())
    assert.match(r.content, /^Not posted: rejected: wrong ticket/)
    assert.equal(f.calls.length, 1)

    ;[tool] = defineTools({ env: cloudEnv, cwd: () => repo, assert: async () => { throw new Error("step ended") } })
    await assert.rejects(tool.execute({ action: "post" }, ctxOf()), /step ended/)
    assert.equal(f.calls.length, 1)

    ;[tool] = defineTools({ env: cloudEnv, cwd: () => repo })
    r = await tool.execute({ action: "post" }, ctxOf())
    assert.match(r.content, /cannot ask for approval/)
    assert.equal(f.calls.length, 1)

    r = await tool.execute({ ticket: "nonsense" }, ctxOf())
    assert.match(r.content, /not a Jira key/)
  } finally {
    globalThis.fetch = realFetch
  }
})

await test("tool: MCP route hands the approved text to the agent; approval_id REST fallback is one-shot", async () => {
  const realFetch = globalThis.fetch
  const f = mockFetch(201, { id: "77" })
  globalThis.fetch = f
  try {
    const [tool] = defineTools({ env: cloudEnv, cwd: () => repo, listTools: async () => [{ id: "jira_add_comment" }, { id: "read" }], assert: async () => {} })
    const r = await tool.execute({ action: "post" }, ctxOf())
    assert.equal(f.calls.length, 0, "MCP route must not use REST")
    assert.match(r.content, /^The user approved this comment\./)
    assert.match(r.content, /found: jira_add_comment/)
    const id = /"approval_id":"(jc_[0-9a-f]{12})"/.exec(r.content)[1]
    const p1 = await tool.execute({ action: "post", approval_id: id }, ctxOf())
    assert.match(p1.content, /^Posted to PROJ-123/)
    assert.equal(f.calls.length, 1)
    const p2 = await tool.execute({ action: "post", approval_id: id }, ctxOf())
    assert.match(p2.content, /already used/)
    assert.equal(f.calls.length, 1)
    const [noRest] = defineTools({ env: baseEnv, cwd: () => repo })
    const id2 = createApproval({ ticket: "PROJ-123", markdown: "x" }, baseEnv)
    assert.match((await noRest.execute({ approval_id: id2 }, ctxOf())).content, /REST is not configured/)
  } finally {
    globalThis.fetch = realFetch
  }
})

function fakeTui({ confirm = true, prompt, session = SID, servers = [], promptFails = false } = {}) {
  const log = { alerts: [], toasts: [], confirms: [], prompts: [], dialogPrompts: [], layers: [] }
  const ctx = {
    location: { directory: repo },
    data: { session: { get: (id) => (id === SID ? { id, location: { directory: repo } } : undefined) }, location: { mcp: { server: { list: () => servers } } } },
    client: { session: { prompt: async (input) => { if (promptFails) throw new Error("server down"); log.prompts.push(input) } } },
    keymap: { layer: (fn) => log.layers.push(fn()) },
    ui: {
      router: { current: () => (session ? { type: "session", sessionID: session } : { type: "home" }) },
      toast: { show: (o) => log.toasts.push(o) },
      dialog: {
        alert: async (o) => void log.alerts.push(o),
        confirm: async (o) => (log.confirms.push(o), confirm),
        prompt: async (o) => (log.dialogPrompts.push(o), prompt),
      },
    },
  }
  return { ctx, log }
}

await test("TUI /jira-comment: preview, cancel posts nothing, REST post, MCP hand-off", async () => {
  // cancel
  let f = mockFetch()
  let { ctx, log } = fakeTui({ confirm: false })
  let r = await createJiraCommand(ctx, { env: cloudEnv, fetchImpl: f }).run("PROJ-123 waiting for API review")
  assert.equal(log.confirms.length, 1)
  assert.equal(log.confirms[0].title, "Jira comment · PROJ-123 · preview")
  assert.deepEqual(log.confirms[0].label, { confirm: "Post", cancel: "Cancel" })
  assert.match(log.confirms[0].message, /- waiting for API review/)
  assert.match(log.confirms[0].message, /Post via: Jira REST v3/)
  assert.match(log.confirms[0].message, /Template: .*jira-comment-template\.md/)
  assert.equal(f.calls.length, 0)
  assert.equal(r.posted, false)

  // REST post
  ;({ ctx, log } = fakeTui({ confirm: true }))
  r = await createJiraCommand(ctx, { env: cloudEnv, fetchImpl: f }).run("")
  assert.equal(f.calls.length, 1)
  assert.equal(r.posted, true)
  assert.equal(log.toasts.at(-1).variant, "success")

  // REST error -> alert with the exact error
  ;({ ctx, log } = fakeTui({ confirm: true }))
  r = await createJiraCommand(ctx, { env: cloudEnv, fetchImpl: mockFetch(403, { errorMessages: ["No permission"] }) }).run("")
  assert.match(log.alerts[0].message, /HTTP 403: No permission/)

  // MCP: Jira server connected -> prompt to the agent, no HTTP
  f = mockFetch()
  ;({ ctx, log } = fakeTui({ confirm: true, servers: [{ name: "jira", status: { status: "connected" } }] }))
  r = await createJiraCommand(ctx, { env: cloudEnv, fetchImpl: f }).run("")
  assert.equal(f.calls.length, 0)
  assert.equal(r.posted, "sent-to-agent")
  assert.equal(log.prompts[0].sessionID, SID)
  assert.match(log.prompts[0].text, /Post the comment below to Jira issue PROJ-123/)
  assert.ok(readApproval(r.approvalID, baseEnv).ok)

  // hand-off failure is reported
  ;({ ctx, log } = fakeTui({ confirm: true, promptFails: true }))
  r = await createJiraCommand(ctx, { env: baseEnv }).run("")
  assert.match(log.alerts[0].message, /server down/)
})

await test("TUI /jira-comment: no session, no ticket, off in /pm", async () => {
  let { ctx, log } = fakeTui({ session: null })
  await createJiraCommand(ctx, { env: baseEnv }).run("")
  assert.match(log.alerts[0].message, /Open a session first/)

  // a session on a branch without a ticket -> asks for the key
  g("stash", "-q")
  g("checkout", "-q", "-b", "feature/no-key", "main")
  try {
    ;({ ctx, log } = fakeTui({ prompt: "proj-123", confirm: false }))
    await createJiraCommand(ctx, { env: baseEnv }).run("")
    assert.equal(log.dialogPrompts.length, 1)
    assert.equal(log.confirms[0].title, "Jira comment · PROJ-123 · preview")
    ;({ ctx, log } = fakeTui({ prompt: "nope" }))
    await createJiraCommand(ctx, { env: baseEnv }).run("")
    assert.match(log.alerts[0].message, /not a Jira key/)
    ;({ ctx, log } = fakeTui({ prompt: undefined }))
    await createJiraCommand(ctx, { env: baseEnv }).run("")
    assert.equal(log.confirms.length, 0)
  } finally {
    g("checkout", "-q", "pkr/PROJ-123")
    g("stash", "pop", "-q")
  }

  await writeFile(baseEnv.OPENCODE_PLUGINS_STATE, JSON.stringify({ version: 1, disabled: ["jira-comment"] }))
  try {
    ;({ ctx, log } = fakeTui())
    await createJiraCommand(ctx, { env: baseEnv }).run("")
    assert.match(log.alerts[0].message, /switched off/)
    assert.equal(log.confirms.length, 0)
  } finally {
    await rm(baseEnv.OPENCODE_PLUGINS_STATE, { force: true })
  }
})

await test("TUI helpers + registration: only one slash command", async () => {
  assert.deepEqual(jiraServers([{ name: "jira", status: { status: "connected" } }, { name: "atlassian", status: { status: "failed", error: "x" } }, { name: "github", status: { status: "connected" } }]), ["jira"])
  const msg = previewMessage({ markdown: "x\n", via: "mcp", rest: restConfig(baseEnv), servers: ["jira"], env: baseEnv })
  assert.match(msg, /Post via: the agent's Jira MCP tool \(jira\)/)
  const { ctx, log } = fakeTui()
  await tui.setup(ctx)
  const cmds = log.layers.flatMap((l) => l.commands)
  assert.equal(cmds.length, 1)
  assert.deepEqual(cmds[0].slash, { name: "jira-comment", arguments: true })
  assert.equal(tui.id, "jira-comment-tui")
})

await test("server plugin setup: tool, context hook, permission hook, /pm soft toggle", async () => {
  const added = []
  const hooks = {}
  const ctx = {
    location: { directory: repo },
    tool: { transform: async (cb) => cb({ add: (t) => added.push(t) }), list: async () => [] },
    session: { hook: async (n, cb) => void (hooks[`session.${n}`] = cb) },
    permission: { hook: async (n, cb) => void (hooks[`permission.${n}`] = cb), assert: async () => {} },
  }
  await plugin.setup(ctx)
  assert.equal(plugin.id, "jira-comment")
  assert.deepEqual(added.map((t) => t.name), ["jira_comment"])
  assert.equal(added[0].options.codemode, false)
  const e = { action: "jira_comment.post", resources: ["PROJ-1"], effect: "allow", metadata: {} }
  await hooks["permission.evaluate"](e)
  assert.equal(e.effect, "ask")
  const ev = { tools: { jira_comment: {}, read: {} } }
  await hooks["session.context"](ev)
  assert.ok(ev.tools.jira_comment)
  await writeFile(baseEnv.OPENCODE_PLUGINS_STATE, JSON.stringify({ version: 1, disabled: ["jira-comment"] }))
  try {
    await hooks["session.context"](ev)
    assert.equal(ev.tools.jira_comment, undefined)
    const r = await added[0].execute({}, ctxOf())
    assert.match(r.content, /disabled in the plugin manager/)
  } finally {
    await rm(baseEnv.OPENCODE_PLUGINS_STATE, { force: true })
  }
})

await rm(dir, { recursive: true, force: true })
console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""} (${runtime})`)
