// opencode-jira-comment shared code: builds a short changelog-style Jira comment from what was done in a session
// (todo-tracker state + git commits + diff stat), renders it as Markdown / Atlassian Document Format (Cloud v3) /
// wiki markup (Server/DC v2), posts it through the Jira REST API, and keeps one-shot approvals written by the
// /jira-comment preview dialog. Used by server.js (tool jira_comment) and tui.js (/jira-comment).

import { readFileSync, writeFileSync, mkdirSync, renameSync, rmSync, readdirSync, statSync, appendFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import path from "node:path"
import os from "node:os"

export const PLUGIN_ID = "jira-comment"
export const APPROVAL_TTL_MS = 30 * 60 * 1000
const MAX_ITEMS = 15
const MAX_COMMITS = 12

// ---------------------------------------------------------------------------
// paths
// ---------------------------------------------------------------------------

export function configDir(env = process.env) {
  if (env.OPENCODE_CONFIG_DIR) return path.resolve(env.OPENCODE_CONFIG_DIR)
  return env.XDG_CONFIG_HOME ? path.join(env.XDG_CONFIG_HOME, "opencode") : path.join(os.homedir(), ".config", "opencode")
}

/** Optional comment template (Markdown with {{placeholders}}). */
export function templatePath(env = process.env) {
  return env.OPENCODE_JIRA_TEMPLATE ? path.resolve(env.OPENCODE_JIRA_TEMPLATE) : path.join(configDir(env), "jira-comment-template.md")
}

/** Same folder rules as todo-tracker/shared.js (OPENCODE_TODO_DIR, XDG_DATA_HOME, ~/.local/share). */
export function todoDir(env = process.env) {
  if (env.OPENCODE_TODO_DIR) return path.resolve(env.OPENCODE_TODO_DIR)
  const base = env.XDG_DATA_HOME ? env.XDG_DATA_HOME : path.join(os.homedir(), ".local", "share")
  return path.join(base, "opencode", "todo-tracker")
}

export function dataDir(env = process.env) {
  if (env.OPENCODE_JIRA_DIR) return path.resolve(env.OPENCODE_JIRA_DIR)
  const base = env.XDG_DATA_HOME ? env.XDG_DATA_HOME : path.join(os.homedir(), ".local", "share")
  return path.join(base, "opencode", "jira-comment")
}

/** False while the plugin manager (/pm) has jira-comment switched off (same file as the soft-toggle snippet). */
export function pluginOn(env = process.env) {
  const file = env.OPENCODE_PLUGINS_STATE ? path.resolve(env.OPENCODE_PLUGINS_STATE) : path.join(configDir(env), "plugins-state.json")
  try {
    const list = JSON.parse(readFileSync(file, "utf8")).disabled
    return !(Array.isArray(list) && list.includes(PLUGIN_ID))
  } catch {
    return true
  }
}

// ---------------------------------------------------------------------------
// ticket detection
// ---------------------------------------------------------------------------

const KEY_RE = /(?:^|[^A-Za-z0-9])([A-Za-z][A-Za-z0-9]{1,9}-\d{1,7})(?![0-9])/

/** "PROJ-123", "proj-123" -> "PROJ-123"; anything else -> undefined. */
export function normalizeTicket(s) {
  const m = /^\s*([A-Za-z][A-Za-z0-9]{1,9}-\d{1,7})\s*$/.exec(String(s ?? ""))
  return m ? m[1].toUpperCase() : undefined
}

/** Ticket from a branch name: pkr/PROJ-123, feature/proj-123-fix-login, PROJ-123_short ... */
export function ticketFromBranch(branch) {
  if (!branch || typeof branch !== "string") return undefined
  for (const part of branch.split("/").reverse()) {
    const m = KEY_RE.exec(part)
    if (m) return m[1].toUpperCase()
  }
  return undefined
}

/** Ticket from a commit subject in the "PROJ-123 | short description" convention. */
export function ticketFromSubject(subject) {
  const m = /^\s*\[?([A-Za-z][A-Za-z0-9]{1,9}-\d{1,7})\]?\s*[|:]/.exec(String(subject ?? ""))
  return m ? m[1].toUpperCase() : undefined
}

/** "PROJ-123 | add validation" -> "add validation" (only when the prefix is the ticket). */
export function stripTicketPrefix(subject, ticket) {
  const s = String(subject ?? "").trim()
  const t = ticketFromSubject(s)
  if (t && (!ticket || t === ticket)) return s.replace(/^\s*\[?[A-Za-z][A-Za-z0-9]*-\d+\]?\s*[|:]\s*/, "")
  return s
}

/** Splits "/jira-comment" arguments: optional ticket first, the rest is a note. */
export function parseArgs(input) {
  const text = String(input ?? "").trim()
  if (!text) return { ticket: undefined, note: "" }
  const [first, ...rest] = text.split(/\s+/)
  const t = normalizeTicket(first)
  return t ? { ticket: t, note: rest.join(" ").trim() } : { ticket: undefined, note: text }
}

// ---------------------------------------------------------------------------
// git (execFile, never a shell; works the same with git.exe on Windows)
// ---------------------------------------------------------------------------

export function makeGit(cwd, { timeout = 8000 } = {}) {
  return (...args) => {
    try {
      return execFileSync("git", args, { cwd, encoding: "utf8", timeout, windowsHide: true, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 4 * 1024 * 1024 }).trim()
    } catch {
      return undefined
    }
  }
}

const BASE_CANDIDATES = ["origin/HEAD", "origin/main", "origin/master", "origin/develop", "origin/dev", "main", "master", "develop", "dev"]

/**
 * What git says about the work on this branch. git(...args) -> stdout | undefined (injectable for tests).
 * -> { repo, branch, base, commits: [{ hash, subject }], shortstat, uncommitted }
 */
export function gitInfo(git, { ticket, base: wanted } = {}) {
  if (git("rev-parse", "--is-inside-work-tree") !== "true") return { repo: false, branch: undefined, base: undefined, commits: [], shortstat: "", uncommitted: "" }
  let branch = git("rev-parse", "--abbrev-ref", "HEAD")
  if (branch === "HEAD") branch = undefined
  let base
  for (const cand of [wanted, ...BASE_CANDIDATES].filter(Boolean)) {
    const name = cand === "origin/HEAD" ? git("rev-parse", "--abbrev-ref", "origin/HEAD") : cand
    if (!name || name === branch || name === `origin/${branch}`) continue
    if (git("rev-parse", "--verify", "--quiet", `${name}^{commit}`) === undefined) continue
    const mb = git("merge-base", "HEAD", name)
    if (!mb) continue
    base = name
    break
  }
  let lines = []
  if (base) lines = (git("log", "--no-merges", `--max-count=${MAX_COMMITS * 4}`, "--format=%h%x09%s", `${base}..HEAD`) || "").split("\n")
  else if (ticket) lines = (git("log", "--no-merges", "--max-count=200", "--format=%h%x09%s") || "").split("\n").filter((l) => l.toUpperCase().includes(ticket))
  let commits = lines.filter(Boolean).map((l) => {
    const i = l.indexOf("\t")
    return { hash: l.slice(0, i), subject: l.slice(i + 1) }
  })
  // On a shared branch, keep only commits of this ticket when some of them name it.
  if (ticket && commits.some((c) => c.subject.toUpperCase().includes(ticket))) commits = commits.filter((c) => c.subject.toUpperCase().includes(ticket) || !ticketFromSubject(c.subject))
  const shortstat = base ? git("diff", "--shortstat", `${base}...HEAD`) || "" : ""
  const uncommitted = git("diff", "--shortstat", "HEAD") || ""
  return { repo: true, branch, base, commits, shortstat, uncommitted }
}

/** " 4 files changed, 120 insertions(+), 30 deletions(-)" -> "4 files changed, +120 / -30" */
export function formatShortstat(s) {
  const t = String(s ?? "").trim()
  if (!t) return ""
  const files = /(\d+) files? changed/.exec(t)?.[1]
  const ins = /(\d+) insertions?\(\+\)/.exec(t)?.[1] || "0"
  const del = /(\d+) deletions?\(-\)/.exec(t)?.[1] || "0"
  if (!files) return t
  return `${files} file${files === "1" ? "" : "s"} changed, +${ins} / -${del}`
}

// ---------------------------------------------------------------------------
// todo-tracker state (read-only)
// ---------------------------------------------------------------------------

const normStatus = (s) => {
  const v = String(s ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_")
  if (["done", "completed", "complete", "finished", "closed", "resolved"].includes(v)) return "done"
  if (["in_progress", "inprogress", "doing", "active", "started", "wip"].includes(v)) return "in_progress"
  if (["cancelled", "canceled", "skipped", "dropped", "wontfix", "obsolete"].includes(v)) return "cancelled"
  return "pending"
}

export function readTodos(sessionID, env = process.env) {
  if (!sessionID) return []
  const safe = String(sessionID).replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 120)
  try {
    const raw = JSON.parse(readFileSync(path.join(todoDir(env), `${safe}.json`), "utf8"))
    return (Array.isArray(raw?.items) ? raw.items : []).filter((x) => x && typeof x.content === "string" && x.content.trim()).map((x) => ({ content: x.content.trim(), status: normStatus(x.status), source: x.source, file: x.file, line: x.line }))
  } catch {
    return []
  }
}

// ---------------------------------------------------------------------------
// the comment model
// ---------------------------------------------------------------------------

const clip = (s, n = 200) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim()
  return t.length > n ? t.slice(0, n - 1) + "…" : t
}
const list = (v) => (Array.isArray(v) ? v : typeof v === "string" && v.trim() ? v.split(/\r?\n/) : []).map((x) => clip(String(x).replace(/^\s*[-*•]\s*/, ""))).filter(Boolean)

/**
 * Builds the comment model.
 * todos: todo-tracker items; git: gitInfo(); extra: { done, remaining, notes } added by the agent or the user.
 */
export function buildModel({ ticket, todos = [], git = {}, extra = {} }) {
  const plan = todos.filter((x) => x.source !== "code")
  const done = plan.filter((x) => x.status === "done").map((x) => clip(x.content))
  const remaining = plan.filter((x) => x.status === "pending" || x.status === "in_progress").map((x) => clip(x.content) + (x.status === "in_progress" ? " (in progress)" : ""))
  const dropped = plan.filter((x) => x.status === "cancelled").map((x) => clip(x.content))
  const codeTodos = todos.filter((x) => x.source === "code" && x.status !== "done" && x.status !== "cancelled")
  const commits = (git.commits || []).slice(0, MAX_COMMITS).map((c) => ({ hash: c.hash, subject: clip(stripTicketPrefix(c.subject, ticket), 120) }))
  // No task list in this session: the commits are what was done.
  const doneAll = [...done, ...list(extra.done)]
  if (!plan.length && !doneAll.length) doneAll.push(...commits.map((c) => c.subject))
  const notes = [...list(extra.notes)]
  if (dropped.length) notes.push(`Dropped: ${dropped.join("; ")}`)
  if (codeTodos.length) notes.push(`${codeTodos.length} TODO/FIXME left in code${codeTodos[0].file ? ` (e.g. ${codeTodos[0].file})` : ""}`)
  if (git.uncommitted) notes.push(`Uncommitted changes: ${formatShortstat(git.uncommitted)}`)
  const rem = [...remaining, ...list(extra.remaining)]
  const total = doneAll.length + rem.length
  return {
    ticket,
    branch: git.branch,
    done: doneAll.slice(0, MAX_ITEMS),
    remaining: rem.slice(0, MAX_ITEMS),
    notes,
    commits,
    moreCommits: Math.max(0, (git.commits || []).length - MAX_COMMITS),
    changes: formatShortstat(git.shortstat),
    progress: total ? { done: doneAll.length, total, pct: Math.round((doneAll.length / total) * 100) } : undefined,
  }
}

export function isEmptyModel(m) {
  return !m.done.length && !m.remaining.length && !m.commits.length && !m.notes.length
}

// ---------------------------------------------------------------------------
// rendering
// ---------------------------------------------------------------------------

const bullets = (items, empty) => (items.length ? items.map((x) => `- ${x}`).join("\n") : empty ? `- ${empty}` : "")

export const DEFAULT_TEMPLATE = `**Progress update{{progress_suffix}}**
{{branch_line}}

**Done**
{{done}}

**Not done / remaining**
{{remaining}}

**Commits**
{{commits}}
{{changes_line}}

**Notes**
{{notes}}
`

export function loadTemplate(env = process.env) {
  try {
    const t = readFileSync(templatePath(env), "utf8")
    return t.trim() ? t : DEFAULT_TEMPLATE
  } catch {
    return DEFAULT_TEMPLATE
  }
}

/** Placeholder values for the template (all plain Markdown strings). */
export function placeholders(m) {
  return {
    ticket: m.ticket || "",
    branch: m.branch || "",
    branch_line: m.branch ? `Branch: \`${m.branch}\`` : "",
    progress: m.progress ? `${m.progress.done}/${m.progress.total} (${m.progress.pct} %)` : "",
    progress_suffix: m.progress ? ` · ${m.progress.done}/${m.progress.total} done (${m.progress.pct} %)` : "",
    done: bullets(m.done, "nothing yet"),
    remaining: bullets(m.remaining, "nothing left"),
    commits: m.commits.length ? m.commits.map((c) => `- \`${c.hash}\` ${c.subject}`).join("\n") + (m.moreCommits ? `\n- … and ${m.moreCommits} more` : "") : "",
    changes: m.changes || "",
    changes_line: m.changes ? `Changes: ${m.changes}` : "",
    notes: bullets(m.notes),
    date: new Date().toISOString().slice(0, 10),
  }
}

/**
 * Model -> Markdown. Unknown placeholders are left as they are; a "**Section**" heading whose body ended up empty is
 * dropped together with its body, and runs of blank lines are collapsed.
 */
export function renderMarkdown(m, template = DEFAULT_TEMPLATE) {
  const v = placeholders(m)
  const filled = template.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (all, k) => (k in v ? v[k] : all))
  const blocks = filled.replace(/\r\n/g, "\n").split(/\n{2,}/).map((b) => b.replace(/^\n+|\n+$/g, "")).filter((b) => b.trim())
  const kept = blocks.filter((b, i) => i === 0 || !/^\*\*[^*\n]+\*\*$/.test(b.trim()))
  return kept.join("\n\n").trim() + "\n"
}

// Inline Markdown (only what the renderer emits: `code`, **bold**) -> ADF text nodes.
function adfInline(text) {
  const out = []
  const re = /`([^`]+)`|\*\*([^*]+)\*\*/g
  let last = 0
  for (const m of text.matchAll(re)) {
    if (m.index > last) out.push({ type: "text", text: text.slice(last, m.index) })
    if (m[1] !== undefined) out.push({ type: "text", text: m[1], marks: [{ type: "code" }] })
    else out.push({ type: "text", text: m[2], marks: [{ type: "strong" }] })
    last = m.index + m[0].length
  }
  if (last < text.length) out.push({ type: "text", text: text.slice(last) })
  return out.filter((n) => n.text)
}

/** Markdown (bullets, **bold** lines, paragraphs, `code`) -> Atlassian Document Format for Jira Cloud REST v3. */
export function toADF(markdown) {
  const content = []
  let bulletsOpen
  for (const raw of String(markdown).replace(/\r\n/g, "\n").split("\n")) {
    const line = raw.trimEnd()
    if (!line.trim()) {
      bulletsOpen = undefined
      continue
    }
    const b = /^\s*[-*]\s+(.*)$/.exec(line)
    if (b) {
      if (!bulletsOpen) content.push((bulletsOpen = { type: "bulletList", content: [] }))
      bulletsOpen.content.push({ type: "listItem", content: [{ type: "paragraph", content: adfInline(b[1]) }] })
      continue
    }
    bulletsOpen = undefined
    const h = /^#{1,6}\s+(.*)$/.exec(line)
    if (h) content.push({ type: "heading", attrs: { level: 3 }, content: adfInline(h[1]) })
    else content.push({ type: "paragraph", content: adfInline(line) })
  }
  return { type: "doc", version: 1, content }
}

/** Markdown -> Jira wiki markup for Server/Data Center REST v2. */
export function toWiki(markdown) {
  return String(markdown)
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) =>
      l
        .replace(/^\s*[-*]\s+/, "* ")
        .replace(/^#{1,6}\s+(.*)$/, "h3. $1")
        .replace(/\*\*([^*]+)\*\*/g, "*$1*")
        .replace(/`([^`]+)`/g, "{{$1}}"),
    )
    .join("\n")
}

// ---------------------------------------------------------------------------
// Jira REST
// ---------------------------------------------------------------------------

/** REST settings from the environment. -> { ok, baseUrl, version, auth, missing[] } */
export function restConfig(env = process.env) {
  const baseUrl = String(env.JIRA_BASE_URL || env.JIRA_URL || "").trim().replace(/\/+$/, "")
  const token = String(env.JIRA_API_TOKEN || env.JIRA_PAT || "").trim()
  const email = String(env.JIRA_EMAIL || env.JIRA_USERNAME || "").trim()
  const missing = []
  if (!baseUrl) missing.push("JIRA_BASE_URL")
  if (!token) missing.push("JIRA_API_TOKEN")
  const forced = String(env.JIRA_API_VERSION || "").trim()
  const cloud = /\.atlassian\.net$/i.test(safeHost(baseUrl))
  const version = forced === "2" || forced === "3" ? forced : cloud ? "3" : "2"
  if (cloud && !email) missing.push("JIRA_EMAIL")
  // Cloud: Basic email:api-token. Server/DC: Bearer personal access token, or Basic user:password when JIRA_EMAIL/JIRA_USERNAME is set.
  const auth = email ? `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}` : `Bearer ${token}`
  return { ok: missing.length === 0, baseUrl, version, auth, missing, cloud }
}

function safeHost(u) {
  try {
    return new URL(u).hostname
  } catch {
    return ""
  }
}

/** Posts a comment. -> { ok, id?, url?, status?, error? }. fetchImpl is injectable for tests. */
export async function postComment({ ticket, markdown, env = process.env, fetchImpl = globalThis.fetch, timeoutMs = 20000 }) {
  const cfg = restConfig(env)
  if (!cfg.ok) return { ok: false, error: `Jira REST is not configured: set ${cfg.missing.join(", ")}` }
  if (!normalizeTicket(ticket)) return { ok: false, error: `invalid ticket key: ${ticket}` }
  const key = normalizeTicket(ticket)
  const url = `${cfg.baseUrl}/rest/api/${cfg.version}/issue/${encodeURIComponent(key)}/comment`
  const body = cfg.version === "3" ? { body: toADF(markdown) } : { body: toWiki(markdown) }
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { Authorization: cfg.auth, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    })
    const text = await res.text().catch(() => "")
    let json
    try {
      json = text ? JSON.parse(text) : undefined
    } catch {}
    if (!res.ok) {
      const msg = json?.errorMessages?.join("; ") || (json?.errors && Object.values(json.errors).join("; ")) || text.slice(0, 300) || res.statusText
      return { ok: false, status: res.status, error: `HTTP ${res.status}: ${msg}${res.status === 401 ? " (check JIRA_EMAIL / JIRA_API_TOKEN)" : res.status === 404 ? " (unknown issue, or no permission to see it)" : ""}` }
    }
    const id = json?.id ? String(json.id) : undefined
    return { ok: true, status: res.status, id, url: `${cfg.baseUrl}/browse/${key}${id ? `?focusedCommentId=${id}` : ""}` }
  } catch (e) {
    return { ok: false, error: e?.name === "AbortError" ? `timed out after ${timeoutMs / 1000} s` : String(e?.message ?? e) }
  } finally {
    clearTimeout(timer)
  }
}

// ---------------------------------------------------------------------------
// approvals: written by the /jira-comment dialog after the user pressed "Post", consumed once
// ---------------------------------------------------------------------------

export const hashText = (t) => createHash("sha256").update(String(t)).digest("hex").slice(0, 16)

function approvalsDir(env) {
  return path.join(dataDir(env), "approvals")
}

export function createApproval({ ticket, markdown, sessionID }, env = process.env, now = Date.now()) {
  const dir = approvalsDir(env)
  mkdirSync(dir, { recursive: true })
  pruneApprovals(env, now)
  const id = `jc_${randomBytes(6).toString("hex")}`
  const file = path.join(dir, `${id}.json`)
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify({ id, ticket, markdown, hash: hashText(markdown), sessionID, createdAt: now }, null, 2))
  renameSync(tmp, file)
  return id
}

/** Reads an unexpired approval. -> { ok, approval? , error? } */
export function readApproval(id, env = process.env, now = Date.now()) {
  if (!/^jc_[0-9a-f]{12}$/.test(String(id ?? ""))) return { ok: false, error: "unknown approval id" }
  try {
    const a = JSON.parse(readFileSync(path.join(approvalsDir(env), `${id}.json`), "utf8"))
    if (now - a.createdAt > APPROVAL_TTL_MS) return { ok: false, error: "approval expired; run /jira-comment again" }
    if (hashText(a.markdown) !== a.hash) return { ok: false, error: "approval was modified" }
    return { ok: true, approval: a }
  } catch {
    return { ok: false, error: "unknown or already used approval id; run /jira-comment again" }
  }
}

export function consumeApproval(id, env = process.env) {
  try {
    rmSync(path.join(approvalsDir(env), `${id}.json`), { force: true })
  } catch {}
}

function pruneApprovals(env, now) {
  try {
    for (const f of readdirSync(approvalsDir(env))) {
      const p = path.join(approvalsDir(env), f)
      if (now - statSync(p).mtimeMs > APPROVAL_TTL_MS * 2) rmSync(p, { force: true })
    }
  } catch {}
}

/** Append-only log of posted comments (JSONL), for "what did I already report". */
export function logPosted(entry, env = process.env) {
  try {
    mkdirSync(dataDir(env), { recursive: true })
    appendFileSync(path.join(dataDir(env), "posted.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n")
  } catch {}
}

// ---------------------------------------------------------------------------
// one call that does it all
// ---------------------------------------------------------------------------

/**
 * Builds the draft for a session. -> { ticket?, model, markdown, git, error? }
 * opts: { sessionID, cwd, ticket?, extra?, env?, git? (injectable runner) }
 */
export function buildDraft({ sessionID, cwd, ticket, extra = {}, env = process.env, git: runner } = {}) {
  const git = runner || makeGit(cwd || process.cwd())
  const todos = readTodos(sessionID, env)
  let t = normalizeTicket(ticket)
  // first pass without the ticket to learn the branch; then filter commits by the ticket
  let info = gitInfo(git, { ticket: t, base: env.OPENCODE_JIRA_BASE })
  if (!t) t = ticketFromBranch(info.branch) || info.commits.map((c) => ticketFromSubject(c.subject)).find(Boolean)
  if (t && !ticket) info = gitInfo(git, { ticket: t, base: env.OPENCODE_JIRA_BASE })
  const model = buildModel({ ticket: t, todos, git: info, extra })
  const markdown = renderMarkdown(model, loadTemplate(env))
  const error = !t
    ? `No Jira ticket found: the branch ${info.branch ? `"${info.branch}" ` : ""}has no key like PROJ-123. Pass it: /jira-comment PROJ-123`
    : isEmptyModel(model)
      ? "Nothing to report yet: no tasks in this session and no commits on this branch."
      : undefined
  return { ticket: t, model, markdown, git: info, todos: todos.length, error }
}

/** Jira-looking MCP comment tools among the registered tools (ids keyed by effective name). */
export function jiraMcpTools(tools) {
  return (Array.isArray(tools) ? tools : [])
    .map((t) => String(t?.id ?? t?.name ?? t ?? ""))
    .filter((id) => /jira|atlassian/i.test(id) && /comment/i.test(id) && !/^jira_comment$/.test(id))
}

// ---------------------------------------------------------------------------
// transport choice + the agent instruction (shared by the tool and /jira-comment)
// ---------------------------------------------------------------------------

/** Which way to post. mcpTools: ids of Jira MCP comment tools found in the registry. */
export function chooseTransport({ wanted, env = process.env, mcpTools = [] }) {
  const w = String(wanted || env.OPENCODE_JIRA_TRANSPORT || "auto").toLowerCase()
  const rest = restConfig(env).ok
  if (w === "rest") return rest ? "rest" : "mcp"
  if (w === "mcp") return "mcp"
  return mcpTools.length || !rest ? "mcp" : "rest"
}

/** The instruction the agent gets for posting an approved comment through its Jira MCP tool. */
export function mcpInstruction({ ticket, markdown, approvalID, mcpTools = [], restOk = false }) {
  return [
    `Post the comment below to Jira issue ${ticket}. The user has already reviewed and approved this exact text, so do not ask again and do not change, shorten or translate it.`,
    mcpTools.length
      ? `Use your Jira MCP tool that adds a comment to an issue (found: ${mcpTools.join(", ")}). Pass the text as the comment body (it is Markdown).`
      : `Use your Jira MCP tool that adds a comment to an issue (for example jira_add_comment or addCommentToJiraIssue). Pass the text as the comment body (it is Markdown).`,
    restOk
      ? `If there is no Jira MCP tool or it fails, call the tool jira_comment with {"action":"post","approval_id":"${approvalID}","transport":"rest"}; it posts the same approved text through the Jira REST API.`
      : `If there is no Jira MCP tool or it fails, report the exact error; do not post the comment any other way.`,
    `Afterwards reply with one short line: posted (with the comment link if you have one) or the exact error.`,
    "",
    "<jira-comment>",
    markdown.trim(),
    "</jira-comment>",
  ].join("\n")
}
