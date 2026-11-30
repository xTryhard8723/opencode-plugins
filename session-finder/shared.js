// opencode-session-finder shared code: a small full-text index of past sessions on disk, search + ranking, snippets,
// summaries. Used by server.js (session_search / session_summary tools, background indexing) and tui.js (/find).
//
// The index is a JSON file, one compact document per session (title, directory, first prompt, user and assistant
// text, compaction summaries, files the agent touched). It is rebuilt incrementally: a session is re-read only when
// its `time.updated` changed. No LLM calls, no npm install, no native modules.

import { readFileSync, writeFileSync, renameSync, mkdirSync, statSync } from "node:fs"
import path from "node:path"
import os from "node:os"

export const INDEX_VERSION = 1
export const DOC_VERSION = 2 // bump when buildDoc changes: older documents are rebuilt on the next refresh
export const MAX_DOC_CHARS = 16000 // text kept per session (user + assistant + summaries)
const MAX_PART = 1200 // chars kept from one message
const MAX_FILES = 40

export function dataDir(env = process.env) {
  if (env.OPENCODE_SESSION_FINDER_DIR) return path.resolve(env.OPENCODE_SESSION_FINDER_DIR)
  const base = env.XDG_DATA_HOME ? env.XDG_DATA_HOME : path.join(os.homedir(), ".local", "share")
  return path.join(base, "opencode", "session-finder")
}
export const indexFile = (env = process.env) => path.join(dataDir(env), "index.json")

/** Milliseconds from a number, an ISO string, a Date or an Effect DateTime ({ epochMillis }). */
export function toMs(v) {
  if (v === undefined || v === null) return 0
  if (typeof v === "number") return Number.isFinite(v) ? v : 0
  if (typeof v === "string") {
    const n = Number(v)
    if (Number.isFinite(n) && v.trim() !== "") return n
    const d = Date.parse(v)
    return Number.isFinite(d) ? d : 0
  }
  if (v instanceof Date) return v.getTime()
  if (typeof v === "object") {
    if (typeof v.epochMillis === "number") return v.epochMillis
    if (typeof v.getTime === "function") return v.getTime()
    if (typeof v.toJSON === "function") return toMs(v.toJSON())
  }
  return 0
}

/** Lowercase, strip diacritics (Czech "přihlášení" matches "prihlaseni"), collapse whitespace. */
export function norm(s) {
  return String(s ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
}

const clip = (s, n) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

export function emptyIndex() {
  return { version: INDEX_VERSION, updatedAt: 0, docs: {} }
}

// ---------------------------------------------------------------------------------------------------------------
// Building one document from a session and its messages
// ---------------------------------------------------------------------------------------------------------------

const PATH_KEYS = ["path", "filePath", "file_path", "file"]

function toolFiles(input) {
  if (!input || typeof input !== "object") return []
  const out = []
  for (const k of PATH_KEYS) if (typeof input[k] === "string" && input[k].length < 300) out.push(input[k])
  for (const k of ["patch", "patchText"]) {
    if (typeof input[k] !== "string") continue
    for (const m of input[k].matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) out.push(m[1].trim())
  }
  return out
}

/** Text pieces of one stored message (SessionMessage.Info of OpenCode 2.x). Defensive: unknown shapes give []. */
export function messageText(m) {
  if (!m || typeof m !== "object") return { role: "other", texts: [], files: [] }
  const type = String(m.type || m.role || "")
  // summaries this plugin inserted (/find ctrl+y) would make the receiving session match everything it summarised
  const desc = String(m.description ?? m.payload?.description ?? "")
  const own = String(m.text ?? m.payload?.text ?? "").trimStart().startsWith("<past-session")
  if (type === "synthetic" && (desc.startsWith("session-finder") || own)) return { role: "other", texts: [], files: [] }
  const texts = []
  const files = []
  if (typeof m.text === "string") texts.push(m.text)
  if (m.payload && typeof m.payload.text === "string") texts.push(m.payload.text)
  if (typeof m.summary === "string") texts.push(m.summary)
  if (typeof m.command === "string") texts.push(m.command)
  if (Array.isArray(m.content)) {
    for (const c of m.content) {
      if (!c || typeof c !== "object") continue
      if (c.type === "text" && typeof c.text === "string") texts.push(c.text)
      else if (c.type === "tool") files.push(...toolFiles(c.state?.input ?? c.input))
    }
  } else if (typeof m.content === "string") texts.push(m.content)
  const role = type === "user" || type === "synthetic" ? "user" : type === "assistant" ? "assistant" : type === "compaction" ? "summary" : type === "shell" ? "user" : "other"
  return { role, texts, files }
}

const relFile = (f, dir) => {
  let s = String(f).replace(/\\/g, "/")
  const d = String(dir || "").replace(/\\/g, "/").replace(/\/+$/, "")
  if (d && s.toLowerCase().startsWith(`${d.toLowerCase()}/`)) s = s.slice(d.length + 1)
  return s
}

/**
 * One index document. `source` is "full" (whole history, from the TUI) or "context" (messages after the last
 * compaction plus its summary, which is all the server plugin API returns).
 */
export function buildDoc(info, messages = [], source = "full") {
  const dir = info?.location?.directory || info?.directory || ""
  const user = []
  const assistant = []
  const summary = []
  const files = new Set()
  let first = ""
  let lastUser = ""
  let lastAssistant = ""
  for (const m of Array.isArray(messages) ? messages : []) {
    const { role, texts, files: f } = messageText(m)
    for (const x of f) if (files.size < MAX_FILES) files.add(relFile(x, dir))
    const text = clip(texts.join("\n"), MAX_PART)
    if (!text) continue
    if (role === "user") {
      if (!first) first = text
      lastUser = text
      user.push(text)
    } else if (role === "assistant") {
      lastAssistant = text
      assistant.push(text)
    } else if (role === "summary") summary.push(text)
  }
  // keep the beginning and the end of long sessions: that is where "what was asked" and "where it ended" live
  const budget = (arr, n) => {
    if (arr.reduce((a, t) => a + t.length, 0) <= n) return arr
    const head = []
    let used = 0
    for (const t of arr) {
      if (used + t.length > n / 2) break
      head.push(t)
      used += t.length
    }
    const tail = []
    used = 0
    for (let i = arr.length - 1; i >= head.length; i--) {
      if (used + arr[i].length > n / 2) break
      tail.unshift(arr[i])
      used += arr[i].length
    }
    return [...head, ...tail]
  }
  return {
    v: DOC_VERSION,
    id: String(info?.id || ""),
    title: String(info?.title || ""),
    dir,
    projectID: info?.projectID || "",
    parentID: info?.parentID || "",
    created: toMs(info?.time?.created),
    updated: toMs(info?.time?.updated),
    archived: Boolean(info?.time?.archived || info?.archived),
    source,
    messages: Array.isArray(messages) ? messages.length : 0,
    first,
    lastUser,
    lastAssistant: clip(lastAssistant, 600),
    user: budget(user, MAX_DOC_CHARS * 0.45),
    assistant: budget(assistant, MAX_DOC_CHARS * 0.35),
    summary: budget(summary, MAX_DOC_CHARS * 0.2),
    files: [...files],
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Index on disk (atomic writes, cached by mtime, merged so the TUI and the server can both write it)
// ---------------------------------------------------------------------------------------------------------------

const cache = { file: "", stamp: "", index: null }
function stampOf(file) {
  try {
    const st = statSync(file)
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return "missing"
  }
}

export function loadIndex(env = process.env) {
  const file = indexFile(env)
  const s = stampOf(file)
  if (cache.file === file && cache.stamp === s && cache.index) return cache.index
  let index = emptyIndex()
  if (s !== "missing") {
    try {
      const raw = JSON.parse(readFileSync(file, "utf8"))
      if (raw && raw.version === INDEX_VERSION && raw.docs && typeof raw.docs === "object") index = raw
    } catch {}
  }
  Object.assign(cache, { file, stamp: s, index })
  return index
}

/** Prefer the newer document; at the same `updated`, a "full" document beats a "context" one. */
export function better(a, b) {
  if (!a) return b
  if (!b) return a
  if ((a.v === DOC_VERSION) !== (b.v === DOC_VERSION)) return a.v === DOC_VERSION ? a : b
  if (b.updated !== a.updated) return b.updated > a.updated ? b : a
  if (a.source === "full" && b.source !== "full") return a
  return b
}

export function saveIndex(index, env = process.env) {
  const file = indexFile(env)
  mkdirSync(path.dirname(file), { recursive: true })
  // merge with what another process may have written meanwhile
  const onDisk = (() => {
    try {
      const raw = JSON.parse(readFileSync(file, "utf8"))
      return raw?.version === INDEX_VERSION ? raw : null
    } catch {
      return null
    }
  })()
  const out = { version: INDEX_VERSION, updatedAt: Date.now(), docs: { ...index.docs } }
  if (onDisk) {
    for (const [id, d] of Object.entries(onDisk.docs || {})) {
      if (index.removed?.includes(id)) continue
      out.docs[id] = better(d, out.docs[id])
    }
  }
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(out))
  renameSync(tmp, file)
  Object.assign(cache, { file, stamp: stampOf(file), index: out })
  return out
}

// ---------------------------------------------------------------------------------------------------------------
// Refresh: list sessions, re-read only the changed ones
// ---------------------------------------------------------------------------------------------------------------

/**
 * @param {object} o
 * @param {(cursor?: string) => Promise<{ data: any[], cursor?: { next?: string } }>} o.listPage  one page, newest first
 * @param {(info: any) => Promise<any[]>} o.readMessages  messages of one session
 * @param {"full"|"context"} o.source
 * @param {number} [o.maxSessions]  newest sessions to keep indexed (default 400)
 * @param {number} [o.concurrency]
 * @param {(done: number, total: number) => void} [o.onProgress]
 */
export async function refreshIndex({ listPage, readMessages, source = "full", maxSessions = 400, concurrency = 4, onProgress, env = process.env, only } = {}) {
  const index = loadIndex(env)
  const docs = { ...index.docs }
  const seen = []
  let cursor
  let complete = false
  for (let guard = 0; guard < 100 && seen.length < maxSessions; guard++) {
    const page = await listPage(cursor)
    const data = Array.isArray(page?.data) ? page.data : []
    seen.push(...data)
    cursor = page?.cursor?.next
    if (!cursor || !data.length) {
      complete = true
      break
    }
  }
  const infos = seen.slice(0, maxSessions).filter((s) => s?.id && (!only || only.includes(s.id)))
  const todo = infos.filter((s) => {
    const d = docs[s.id]
    if (!d || d.v !== DOC_VERSION) return true
    if (d.updated !== toMs(s.time?.updated)) return true
    if (d.title !== String(s.title || "")) return true
    return source === "full" && d.source !== "full"
  })
  let done = 0
  let changed = 0
  const errors = []
  const queue = [...todo]
  const worker = async () => {
    while (queue.length) {
      const info = queue.shift()
      try {
        const messages = await readMessages(info)
        docs[info.id] = better(docs[info.id], buildDoc(info, messages, source))
        changed++
      } catch (e) {
        errors.push(`${info.id}: ${e?.message ?? e}`)
      }
      done++
      onProgress?.(done, todo.length)
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, todo.length)) }, worker))
  // drop sessions that were deleted (only when we saw the whole list)
  const removed = []
  if (complete && !only && seen.length < maxSessions) {
    const alive = new Set(seen.map((s) => s.id))
    for (const id of Object.keys(docs)) if (!alive.has(id)) {
      delete docs[id]
      removed.push(id)
    }
  }
  const saved = changed || removed.length ? saveIndex({ ...index, docs, removed }, env) : index
  return { index: saved, sessions: infos.length, refreshed: changed, removed: removed.length, errors }
}

// ---------------------------------------------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------------------------------------------

const STOP = new Set(["the", "a", "an", "and", "or", "of", "in", "on", "to", "for", "with", "where", "what", "did", "i", "we", "it", "is", "was", "jsem", "se", "na", "v", "ve", "a", "to", "co", "kde", "jak", "je"])

/** Terms of a query; "quoted phrases" stay together. */
export function terms(query) {
  const q = norm(query)
  const out = []
  for (const m of q.matchAll(/"([^"]+)"|(\S+)/g)) {
    const t = (m[1] ?? m[2]).replace(/^[^\p{L}\p{N}#._/-]+|[^\p{L}\p{N}#._/-]+$/gu, "").trim()
    if (!t) continue
    if (!m[1] && STOP.has(t)) continue
    out.push(t)
  }
  return [...new Set(out)]
}

const FIELDS = [
  ["title", 6],
  ["first", 3],
  ["summary", 2.5],
  ["files", 2.5],
  ["user", 2],
  ["assistant", 1],
  ["dir", 1.5],
]

function fieldText(doc, f) {
  const v = doc[f]
  return norm(Array.isArray(v) ? v.join("\n") : v || "")
}

const countOf = (hay, t) => {
  let n = 0
  let i = hay.indexOf(t)
  while (i !== -1 && n < 20) {
    n++
    i = hay.indexOf(t, i + t.length)
  }
  return n
}

/** Score one document: every term must match somewhere (AND); more weight for title / first prompt / files. */
export function scoreDoc(doc, qterms, now = Date.now()) {
  if (!qterms.length) return 0
  let score = 0
  for (const t of qterms) {
    let best = 0
    for (const [f, w] of FIELDS) {
      const n = countOf(fieldText(doc, f), t)
      if (n) best += w * (1 + Math.log2(n))
    }
    if (!best) return 0
    score += best
  }
  const ageDays = Math.max(0, (now - (doc.updated || doc.created || 0)) / 86400000)
  return score * (1 + 0.5 / (1 + ageDays / 7)) // recent sessions win ties
}

/** A ~110-char excerpt around the first match (original casing), and which field it came from. */
export function snippet(doc, qterms, width = 110) {
  const order = ["user", "assistant", "summary", "first", "files", "title"]
  for (const f of order) {
    const arr = Array.isArray(doc[f]) ? doc[f] : [doc[f] || ""]
    for (const raw of arr) {
      const text = String(raw).replace(/\s+/g, " ")
      const n = norm(text)
      let at = -1
      let len = 0
      for (const t of qterms) {
        const i = n.indexOf(t)
        if (i !== -1 && (at === -1 || i < at)) {
          at = i
          len = t.length
        }
      }
      if (at === -1) continue
      const start = Math.max(0, at - Math.floor((width - len) / 3))
      const end = Math.min(text.length, start + width)
      const label = f === "assistant" ? "agent" : f === "user" || f === "first" ? "you" : f
      return { field: label, text: `${start > 0 ? "…" : ""}${text.slice(start, end).trim()}${end < text.length ? "…" : ""}` }
    }
  }
  return { field: "", text: clip(doc.first || doc.lastAssistant || "", width) }
}

const under = (dir, root) => {
  const a = String(dir || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
  const b = String(root || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
  return !!b && (a === b || a.startsWith(`${b}/`))
}

/**
 * @param {object} index
 * @param {string} query  empty -> newest sessions
 * @param {object} [o]  scope "all" | "project" | "directory", projectID, directory, limit, includeSubagents, exclude (ids)
 */
export function search(index, query, o = {}) {
  const qterms = terms(query)
  const limit = Math.max(1, Math.min(Number(o.limit) || 10, 100))
  const exclude = new Set(o.exclude || [])
  const now = o.now ?? Date.now()
  const out = []
  for (const doc of Object.values(index?.docs || {})) {
    if (exclude.has(doc.id)) continue
    if (doc.parentID && !o.includeSubagents) continue
    if (o.scope === "project" && o.projectID && doc.projectID !== o.projectID) continue
    if (o.scope === "directory" && o.directory && !under(doc.dir, o.directory)) continue
    const score = qterms.length ? scoreDoc(doc, qterms, now) : doc.updated || doc.created || 0
    if (!score) continue
    out.push({ doc, score })
  }
  out.sort((a, b) => b.score - a.score || (b.doc.updated || 0) - (a.doc.updated || 0))
  return out.slice(0, limit).map(({ doc, score }) => ({ doc, score, snippet: snippet(doc, qterms) }))
}

// ---------------------------------------------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------------------------------------------

export function fmtDate(ms) {
  if (!ms) return "?"
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export function shortDir(dir, max = 40) {
  const s = String(dir || "").replace(/\\/g, "/")
  if (s.length <= max) return s
  const parts = s.split("/").filter(Boolean)
  let out = parts.pop() || ""
  while (parts.length && out.length + parts[parts.length - 1].length + 1 < max - 2) out = `${parts.pop()}/${out}`
  return `…/${out}`
}

export const displayTitle = (doc) => doc.title || clip(doc.first, 60) || doc.id

/** Plain-text result list for the session_search tool. */
export function renderResults(results, query) {
  if (!results.length) return query ? `No past session matches "${query}".` : "No past sessions indexed yet."
  const lines = [query ? `Sessions matching "${query}" (best first):` : "Most recent sessions:"]
  results.forEach(({ doc, snippet: s }, i) => {
    lines.push(`${i + 1}. ${displayTitle(doc)}  [${doc.id}]`)
    lines.push(`   ${fmtDate(doc.updated || doc.created)} · ${doc.dir || "?"}${doc.parentID ? " · subagent" : ""}`)
    if (s?.text) lines.push(`   ${s.field ? `${s.field}: ` : ""}${s.text}`)
  })
  lines.push("", "Use session_summary with a session id to read what was done there.")
  return lines.join("\n")
}

/** A short, model-friendly summary of one past session (also what /find inserts into the current session). */
export function summarize(doc, { maxChars = 2500 } = {}) {
  if (!doc) return ""
  const lines = [
    `<past-session id="${doc.id}">`,
    `Title: ${displayTitle(doc)}`,
    `Where: ${doc.dir || "?"}`,
    `When: ${fmtDate(doc.created)} → ${fmtDate(doc.updated)} (${doc.messages} messages)`,
  ]
  if (doc.first) lines.push(`First request: ${clip(doc.first, 500)}`)
  if (doc.summary?.length) lines.push(`Compaction summary: ${clip(doc.summary[doc.summary.length - 1], 900)}`)
  const asks = doc.user.slice(1).slice(-4)
  if (asks.length) lines.push("Later requests:", ...asks.map((t) => `- ${clip(t, 200)}`))
  if (doc.files?.length) lines.push(`Files touched: ${doc.files.slice(0, 20).join(", ")}${doc.files.length > 20 ? ", …" : ""}`)
  if (doc.lastAssistant) lines.push(`Where it ended (last agent reply): ${clip(doc.lastAssistant, 500)}`)
  if (doc.source !== "full") lines.push("(Only the part after the last compaction was available.)")
  lines.push("</past-session>")
  let text = lines.join("\n")
  if (text.length > maxChars) text = `${text.slice(0, maxChars - 20)}…\n</past-session>`
  return text
}

/** Prompts that refer to earlier work, in English and Czech ("last time", "minule", "kde jsem řešil"...). */
export const RECALL_RE =
  /\b(last time|previous(ly)? session|earlier session|other session|past session|where did (i|we)|when did (i|we)|we (already )?(did|discussed|fixed|solved)|find (the|my|that) session)\b|\b(minule|posledne|predtim jsem|v jine session|v minule session|kde jsem (to )?(resil|delal|dela)|uz jsme (to )?(resili|delali)|jak jsme (to )?(resili|udelali))\b/

// ---------------------------------------------------------------------------------------------------------------
// Scope "current": search inside one session's messages
// ---------------------------------------------------------------------------------------------------------------

/** "/find --current foo bar" -> { scope: "current", query: "foo bar", explicit: true }. Default scope: all. */
export function parseFindArgs(input) {
  let scope = "all"
  let explicit = false
  const rest = []
  for (const w of String(input ?? "").trim().split(/\s+/).filter(Boolean)) {
    const f = w.toLowerCase()
    if (f === "--current" || f === "-c") {
      scope = "current"
      explicit = true
    } else if (f === "--all" || f === "-a") {
      scope = "all"
      explicit = true
    } else rest.push(w)
  }
  return { scope, query: rest.join(" "), explicit, empty: !String(input ?? "").trim() }
}

/** Matching messages of one session, best first (empty query -> newest messages). */
export function searchMessages(messages, query, { limit = 30 } = {}) {
  const qterms = terms(query)
  const out = []
  ;(Array.isArray(messages) ? messages : []).forEach((m, i) => {
    const { role, texts } = messageText(m)
    if (role === "other") return
    const text = texts.join("\n").trim()
    if (!text) return
    const n = norm(text)
    let score = 0
    if (qterms.length) {
      for (const t of qterms) {
        const c = countOf(n, t)
        if (!c) return
        score += (role === "user" ? 2 : 1) * (1 + Math.log2(c))
      }
    }
    const doc = { [role === "summary" ? "summary" : role]: [text] }
    const s = snippet(doc, qterms)
    out.push({ id: String(m.id || i), role: role === "user" ? "you" : role === "assistant" ? "agent" : "summary", time: toMs(m.time?.created), order: i, score, snippet: s.text, text })
  })
  out.sort((a, b) => (qterms.length ? b.score - a.score : 0) || b.order - a.order)
  return out.slice(0, Math.max(1, Math.min(limit, 200)))
}

export function renderMessageResults(results, query, note = "") {
  if (!results.length) return `${query ? `Nothing in this session matches "${query}".` : "This session has no messages yet."}${note}`
  const lines = [query ? `Messages in this session matching "${query}" (best first):` : "Newest messages in this session:"]
  results.forEach((r, i) => lines.push(`${i + 1}. [${fmtDate(r.time)}] ${r.role}: ${r.snippet}`))
  return lines.join("\n") + note
}
