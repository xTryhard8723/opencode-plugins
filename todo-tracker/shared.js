// opencode-todo-tracker shared code: per-session task state on disk, reducers, rendering, TODO/FIXME scanner.
// Used by server.js (tools, automatic tracking, <todo-tracker> reminder) and tui.js (/todos dialog, sidebar panel).

import { readFileSync, writeFileSync, renameSync, mkdirSync, statSync } from "node:fs"
import path from "node:path"
import os from "node:os"

export const STATUSES = ["pending", "in_progress", "done", "cancelled"]
export const ICON = { done: "✓", in_progress: "▶", pending: "○", cancelled: "✗" }

/** Maps the many ways models write a status to ours (native todowrite uses "completed"). */
export function normStatus(s, fallback = "pending") {
  const v = String(s ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_")
  if (["done", "completed", "complete", "finished", "ok", "closed", "resolved", "x"].includes(v)) return "done"
  if (["in_progress", "inprogress", "doing", "active", "started", "working", "running", "wip", "current"].includes(v)) return "in_progress"
  if (["pending", "todo", "open", "not_started", "queued", "planned", "new", ""].includes(v)) return v === "" ? fallback : "pending"
  if (["cancelled", "canceled", "skipped", "dropped", "wontfix", "won't_fix", "obsolete"].includes(v)) return "cancelled"
  return fallback
}

export function dataDir(env = process.env) {
  if (env.OPENCODE_TODO_DIR) return path.resolve(env.OPENCODE_TODO_DIR)
  const base = env.XDG_DATA_HOME ? env.XDG_DATA_HOME : path.join(os.homedir(), ".local", "share")
  return path.join(base, "opencode", "todo-tracker")
}

export function stateFile(sessionID, env = process.env) {
  const safe = String(sessionID || "default").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 120)
  return path.join(dataDir(env), `${safe}.json`)
}

export function emptyState(sessionID) {
  return { version: 1, sessionID: String(sessionID || ""), updatedAt: "", seq: 0, items: [] }
}

const cache = new Map() // file -> { stamp, state }
export function stamp(file) {
  try {
    const st = statSync(file)
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return "missing"
  }
}

/** Loads a session's state (cached by mtime). Always returns a fresh copy. */
export function loadState(sessionID, env = process.env) {
  const file = stateFile(sessionID, env)
  const s = stamp(file)
  const c = cache.get(file)
  if (c && c.stamp === s) return structuredClone(c.state)
  let state = emptyState(sessionID)
  if (s !== "missing") {
    try {
      const raw = JSON.parse(readFileSync(file, "utf8"))
      if (raw && Array.isArray(raw.items)) state = { ...state, ...raw, items: raw.items.filter((x) => x && typeof x.content === "string").map((x) => ({ ...x, status: normStatus(x.status) })) }
    } catch {}
  }
  cache.set(file, { stamp: s, state })
  return structuredClone(state)
}

export function saveState(state, env = process.env) {
  const file = stateFile(state.sessionID, env)
  mkdirSync(path.dirname(file), { recursive: true })
  state.updatedAt = new Date().toISOString()
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n")
  renameSync(tmp, file)
  cache.set(file, { stamp: stamp(file), state: structuredClone(state) })
  return state
}

/** load -> mutate -> save in one go; returns the new state. */
export function mutateState(sessionID, fn, env = process.env) {
  const state = loadState(sessionID, env)
  fn(state)
  return saveState(state, env)
}

/** False while the plugin manager (/pm) has todo-tracker switched off (same file the soft-toggle snippet reads). */
export function trackerEnabled(env = process.env) {
  const file = env.OPENCODE_PLUGINS_STATE
    ? path.resolve(env.OPENCODE_PLUGINS_STATE)
    : path.join(env.OPENCODE_CONFIG_DIR ? path.resolve(env.OPENCODE_CONFIG_DIR) : env.XDG_CONFIG_HOME ? path.join(env.XDG_CONFIG_HOME, "opencode") : path.join(os.homedir(), ".config", "opencode"), "plugins-state.json")
  try {
    const list = JSON.parse(readFileSync(file, "utf8")).disabled
    return !(Array.isArray(list) && list.includes("todo-tracker"))
  } catch {
    return true
  }
}

// ---------------------------------------------------------------------------
// reducers
// ---------------------------------------------------------------------------

const clip = (s, n) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim()
  return t.length > n ? t.slice(0, n - 1) + "…" : t
}
export const planItems = (state) => state.items.filter((x) => x.source !== "code")
export const codeItems = (state) => state.items.filter((x) => x.source === "code")

function nextId(state) {
  state.seq = Math.max(state.seq || 0, ...state.items.map((x) => Number(/^T(\d+)$/.exec(x.id)?.[1] || 0))) + 1
  return `T${state.seq}`
}

/**
 * Sets the plan. mode "replace" (default) keeps ids/assignees of items whose text matches, "append" adds.
 * items: [{ content, status?, assignee?, note?, id? }] or strings.
 */
export function setPlan(state, items, { mode = "replace" } = {}) {
  const list = (Array.isArray(items) ? items : []).map((x) => (typeof x === "string" ? { content: x } : x)).filter((x) => x && String(x.content ?? x.title ?? x.text ?? "").trim())
  const old = planItems(state)
  const next = mode === "append" ? [...old] : []
  for (const raw of list) {
    const content = clip(raw.content ?? raw.title ?? raw.text, 300)
    const prev = (raw.id && old.find((o) => o.id === raw.id)) || old.find((o) => o.content.toLowerCase() === content.toLowerCase())
    const item = {
      id: prev?.id || (typeof raw.id === "string" && /^T\d+$/.test(raw.id) && !next.some((n) => n.id === raw.id) ? raw.id : undefined),
      content,
      status: normStatus(raw.status, prev?.status || "pending"),
      ...(raw.assignee || prev?.assignee ? { assignee: clip(raw.assignee || prev.assignee, 80) } : {}),
      ...(raw.note || prev?.note ? { note: clip(raw.note || prev.note, 200) } : {}),
    }
    if (mode === "append" && prev) Object.assign(prev, item, { id: prev.id })
    else next.push(item)
  }
  for (const it of next) if (!it.id) it.id = nextId(state)
  state.items = [...next, ...codeItems(state)]
  return state
}

/** Finds a plan item by id ("T3"), 1-based index ("3" / "#3") or text. */
export function findItem(state, ref) {
  const plan = planItems(state)
  const r = String(ref ?? "").trim()
  if (!r) return undefined
  const byId = state.items.find((x) => x.id.toLowerCase() === r.toLowerCase())
  if (byId) return byId
  const n = /^#?(\d+)$/.exec(r)
  if (n) return plan[Number(n[1]) - 1]
  const low = r.toLowerCase()
  return plan.find((x) => x.content.toLowerCase() === low) || plan.find((x) => x.content.toLowerCase().includes(low))
}

/** Applies one update { id, status?, assignee?, note?, content? }. Returns the item or throws. */
export function updateItem(state, upd) {
  const item = findItem(state, upd.id ?? upd.ref ?? upd.item)
  if (!item) throw new Error(`No task "${upd.id ?? upd.ref ?? ""}". Known: ${planItems(state).map((x) => x.id).join(", ") || "none (create them with todo_set)"}`)
  if (upd.status !== undefined) item.status = normStatus(upd.status, item.status)
  if (upd.assignee !== undefined) upd.assignee ? (item.assignee = clip(upd.assignee, 80)) : delete item.assignee
  if (upd.note !== undefined) upd.note ? (item.note = clip(upd.note, 200)) : delete item.note
  if (upd.content) item.content = clip(upd.content, 300)
  return item
}

// ---------------------------------------------------------------------------
// TODO / FIXME in code
// ---------------------------------------------------------------------------

const TODO_RE = /(?:\/\/+|#|\/\*+|<!--|--|;+|'|\*|\bREM\b)\s*(?:\[\s*)?\b(TODO|FIXME|HACK|XXX)\b\s*(?:\([^)]*\))?\s*[:\]-]?\s*(.*)$/i

/** [{ tag, text, line }] for TODO/FIXME/HACK/XXX comments. */
export function scanTodos(text, max = 200) {
  const out = []
  const lines = String(text ?? "").split(/\r?\n/)
  for (let i = 0; i < lines.length && out.length < max; i++) {
    if (lines[i].length > 2000) continue
    const m = TODO_RE.exec(lines[i])
    if (!m) continue
    out.push({ tag: m[1].toUpperCase(), text: clip(m[2].replace(/\*\/\s*$|-->\s*$/, ""), 160), line: i + 1 })
  }
  return out
}

const todoKey = (t) => `${t.tag}:${t.text.toLowerCase()}`

/** TODOs present after an edit but not before it (same tag + text). */
export function newTodos(before, after) {
  const seen = new Map()
  for (const t of scanTodos(before)) seen.set(todoKey(t), (seen.get(todoKey(t)) || 0) + 1)
  const out = []
  for (const t of scanTodos(after)) {
    const k = todoKey(t)
    if (seen.get(k)) seen.set(k, seen.get(k) - 1)
    else out.push(t)
  }
  return out
}

/**
 * Syncs code-noticed items for one file: adds `added`, and drops tracked ones that are no longer in `current`.
 * Returns { added, removed } counts.
 */
export function syncCodeTodos(state, relFile, added, currentText, { max = 20 } = {}) {
  const still = new Set(scanTodos(currentText).map(todoKey))
  let removed = 0
  state.items = state.items.filter((x) => {
    if (x.source !== "code" || x.file !== relFile) return true
    if (still.has(`${x.tag}:${String(x.text).toLowerCase()}`)) return true
    removed++
    return false
  })
  let addedN = 0
  for (const t of added) {
    if (codeItems(state).length >= max) break
    if (state.items.some((x) => x.source === "code" && x.file === relFile && x.tag === t.tag && x.text.toLowerCase() === t.text.toLowerCase())) continue
    state.items.push({ id: nextId(state), source: "code", status: "pending", tag: t.tag, text: t.text, file: relFile, line: t.line, content: `${t.tag} ${relFile}:${t.line}${t.text ? ` — ${t.text}` : ""}` })
    addedN++
  }
  // keep current line numbers fresh
  const lines = new Map(scanTodos(currentText).map((t) => [todoKey(t), t.line]))
  for (const x of state.items) if (x.source === "code" && x.file === relFile && lines.has(`${x.tag}:${String(x.text).toLowerCase()}`)) {
    x.line = lines.get(`${x.tag}:${String(x.text).toLowerCase()}`)
    x.content = `${x.tag} ${relFile}:${x.line}${x.text ? ` — ${x.text}` : ""}`
  }
  return { added: addedN, removed }
}

// ---------------------------------------------------------------------------
// rendering
// ---------------------------------------------------------------------------

export function counts(state) {
  const plan = planItems(state).filter((x) => x.status !== "cancelled")
  const done = plan.filter((x) => x.status === "done").length
  const active = plan.filter((x) => x.status === "in_progress").length
  const pending = plan.filter((x) => x.status === "pending").length
  return { total: plan.length, done, active, pending, open: active + pending, pct: plan.length ? Math.round((done / plan.length) * 100) : 0, code: codeItems(state).length }
}

export function progressBar(c, width = 10) {
  const filled = c.total ? Math.round((c.done / c.total) * width) : 0
  return `${"█".repeat(filled)}${"░".repeat(width - filled)}`
}

export function header(state) {
  const c = counts(state)
  return `[${c.done}/${c.total} ${c.pct}%] ${progressBar(c)}${c.active ? `  ▶ ${c.active} in progress` : ""}${c.pending ? `  ○ ${c.pending} pending` : ""}`
}

/** Text table for todo_list / tool results. */
export function render(state) {
  const plan = planItems(state)
  const code = codeItems(state)
  if (!plan.length && !code.length) return "No tasks yet. Create a checklist with todo_set."
  const lines = []
  if (plan.length) {
    lines.push(`Tasks ${header(state)}`)
    for (const x of plan) lines.push(`${ICON[x.status]} ${x.id.padEnd(4)} ${x.content}${x.assignee ? `  [${x.assignee}]` : ""}${x.note ? `  — ${x.note}` : ""}`)
  }
  if (code.length) {
    lines.push(`${plan.length ? "\n" : ""}Noticed in code (new TODO/FIXME from edits, not blocking):`)
    for (const x of code) lines.push(`${ICON[x.status]} ${x.id.padEnd(4)} ${x.content}`)
  }
  lines.push("\nLegend: ✓ done  ▶ in progress  ○ pending  ✗ cancelled")
  return lines.join("\n")
}

/** The compact <todo-tracker> block injected while tasks are open, or "" when nothing is open. */
export function reminder(state, { maxItems = 10 } = {}) {
  const c = counts(state)
  if (!c.open) return ""
  const open = planItems(state).filter((x) => x.status === "in_progress" || x.status === "pending")
  const shown = [...open.filter((x) => x.status === "in_progress"), ...open.filter((x) => x.status === "pending")].slice(0, maxItems)
  const code = codeItems(state).filter((x) => x.status === "pending")
  return [
    `<todo-tracker done="${c.done}" total="${c.total}" open="${c.open}">`,
    "Task list for this session. Do not tell the user the work is finished while a task below is still open: finish it, or mark it cancelled with a reason. Keep statuses current with todo_update (in_progress when you start a task, done once it is verified).",
    ...shown.map((x) => `${ICON[x.status]} ${x.id} ${x.status}: ${x.content}${x.assignee ? ` [${x.assignee}]` : ""}`),
    ...(open.length > shown.length ? [`… and ${open.length - shown.length} more (todo_list)`] : []),
    ...(code.length ? [`Noticed ${code.length} new TODO/FIXME comment(s) in edited files (not blocking): ${code.slice(0, 3).map((x) => `${x.file}:${x.line}`).join(", ")}${code.length > 3 ? ", …" : ""}`] : []),
    "</todo-tracker>",
  ].join("\n")
}
