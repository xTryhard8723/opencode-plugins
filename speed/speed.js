// opencode-speed: smaller, faster model requests for OpenCode 2.x, in one drop-in file.
//
// What it does (all local, deterministic, no LLM calls, no npm install, no build, no server):
//   1. Context pruning before every agent-loop model request (ctx.session.hook("context")):
//      - dedup:     an older result of an identical tool call (same tool + same input) is replaced
//                   by a short placeholder; the newest result stays verbatim.
//      - stale:     an older `read` of a file that was later changed by `edit`/`write` is replaced.
//      - errors:    large string inputs of failed tool calls (e.g. a 10 KB oldString that did not
//                   match) are replaced; the error message itself is kept.
//      - trim:      very large outputs of older shell/grep/glob/web calls keep their head and tail.
//      The most recent tool results are never touched, the stored session is never modified
//      (only the outgoing request), and pruning is applied in batches so the provider's prompt
//      cache is broken rarely instead of on every request.
//   2. Line-range edits (port of OpenSlimedit's line-range edit, MIT): the model may pass
//      oldString "lines:55-64" instead of re-typing those lines. That saves output tokens, the
//      slowest part of a request. It is only expanded when the file is byte-identical to what the
//      agent last read in this session, so stale line numbers can never edit the wrong lines.
//   3. Optional (off by default): shorter descriptions for a few built-in tools (OpenSlimedit idea).
//
// Inspired by Dynamic Context Pruning (Tarquinen/opencode-dynamic-context-pruning, AGPL-3.0): the
// pruning strategies are re-implemented from its documented behaviour, no DCP code is used.
// Line-range edit and description slimming are ported from OpenSlimedit
// (ASidorenkoCode/openslimedit, MIT, Copyright (c) 2026 Artur).
//
// OpenCode 2 contract used here (verified against @opencode/cli 2.4.2):
//   export default { id, setup(ctx) }                          <- what Plugin.define() returns
//   ctx.session.hook("context", e => { e.messages = [...]; e.tools.edit.description += ... })
//   ctx.tool.hook("execute.before", e => { e.input.oldString = ... })   <- may throw to fail the call
//   ctx.tool.hook("execute.after",  e => { e.tool, e.input, e.status })
//
// Install: copy this one file into ~/.config/opencode/plugins/ (or <project>/.opencode/plugins/)
// and restart OpenCode.

import path from "node:path"
import { readFile, appendFile } from "node:fs/promises"
import { createHash } from "node:crypto"

// ---------------------------------------------------------------------------
// opencode-plugin-manager:soft-toggle v1 (identical block in every plugin of this repo)
// The plugin manager (manager/tui.js, /pm) writes <opencode config dir>/plugins-state.json:
//   { "version": 1, "disabled": ["simple-memory", ...] }
// A plugin listed there stays loaded but goes quiet at once (no restart, next hook call): its hooks do nothing,
// its tools are removed from model requests and refuse to run. Re-enabling is just as instant.
// ---------------------------------------------------------------------------
import { statSync as pmStatSync, readFileSync as pmReadFileSync } from "node:fs"
import pmPath from "node:path"
import pmOs from "node:os"

const PM_TOGGLE = { mtime: "", file: "", disabled: new Set() }

export function pluginsStatePath(env = process.env) {
  if (env.OPENCODE_PLUGINS_STATE) return pmPath.resolve(env.OPENCODE_PLUGINS_STATE)
  const dir = env.OPENCODE_CONFIG_DIR
    ? pmPath.resolve(env.OPENCODE_CONFIG_DIR)
    : env.XDG_CONFIG_HOME
      ? pmPath.join(env.XDG_CONFIG_HOME, "opencode")
      : pmPath.join(pmOs.homedir(), ".config", "opencode")
  return pmPath.join(dir, "plugins-state.json")
}

/** True unless the plugin manager disabled this plugin id. Cheap: one stat() per call, JSON parsed only on change. */
export function pluginEnabled(id, env = process.env) {
  const file = pluginsStatePath(env)
  let stamp = "missing"
  try {
    const st = pmStatSync(file)
    stamp = `${st.mtimeMs}:${st.size}`
  } catch {}
  if (file !== PM_TOGGLE.file || stamp !== PM_TOGGLE.mtime) {
    PM_TOGGLE.file = file
    PM_TOGGLE.mtime = stamp
    let list = []
    if (stamp !== "missing") {
      try {
        list = JSON.parse(pmReadFileSync(file, "utf8")).disabled
      } catch {}
    }
    PM_TOGGLE.disabled = new Set(Array.isArray(list) ? list.map(String) : [])
  }
  return !PM_TOGGLE.disabled.has(id)
}

/** Forget the cached state (tests). */
export function resetPluginToggleCache() {
  PM_TOGGLE.mtime = ""
  PM_TOGGLE.file = ""
}

/** Wraps tool definitions so they refuse to run while the plugin is disabled. */
export function gateTools(id, tools) {
  return tools.map((tool) => ({
    ...tool,
    async execute(...args) {
      if (!pluginEnabled(id)) return { content: `[${id}] is disabled in the plugin manager (/pm). Ask the user to enable it.` }
      return tool.execute(...args)
    },
  }))
}

/** In a session "context" hook: drop this plugin's tools from the request while it is disabled. */
export function hideTools(event, names) {
  if (!event?.tools) return
  for (const name of names) delete event.tools[name]
}
// --------------------------- end soft-toggle v1 ----------------------------


const PLUGIN_ID = "speed"

export const DEFAULTS = {
  enabled: true,
  prune: true, // master switch for all context pruning
  dedup: true,
  stale: true,
  purgeErrors: true,
  trim: true,
  protectRecent: 6, // newest tool results that are never pruned
  minBatchChars: 20000, // prune only once at least this much (~5k tokens) can be saved; 0 = every request
  trimAboveChars: 8000, // older outputs longer than this are trimmed ...
  trimKeepHead: 1500, // ... to their first N characters ...
  trimKeepTail: 2500, // ... and last N characters
  errorInputAboveChars: 400, // failed-call string inputs longer than this are replaced
  lineRangeEdit: true,
  slimDescriptions: false,
}

// Tools whose repeated identical calls are safe to collapse to the newest result.
const DEDUP_TOOLS = new Set(["read", "glob", "grep", "list", "shell", "bash", "webfetch", "websearch", "codesearch"])
// Tools whose large outputs may be trimmed once they are old.
const TRIM_TOOLS = new Set(["shell", "bash", "grep", "glob", "list", "webfetch", "websearch", "codesearch", "execute"])
// Tools that change files (their later success makes an older read of the same file stale).
const WRITE_TOOLS = new Set(["edit", "write", "multiedit"])
// Never touched: instructions, user answers, delegated work, our own tags.
const PROTECTED_TOOLS = new Set(["skill", "question", "subagent", "task", "todowrite", "todoread"])

export const MARK = "[speed]"
const LINE_RANGE_RE = /^\s*lines?\s*:\s*(\d+)\s*(?:-\s*(\d+))?\s*$/i
export const EDIT_HINT =
  ' To replace whole lines you read, oldString may instead be "lines:START-END" (1-based, inclusive, from your latest Read of that file, e.g. "lines:55-64" or "lines:7") and newString is the full replacement text for those lines; the range is rejected if the file changed since that Read.'

// OpenSlimedit-style short descriptions, rewritten for OpenCode 2.4 tool names/semantics (opt-in).
const SLIM = {
  read: "Read a file or directory. Text lines are prefixed '<line>: ' (not part of the file). Use offset/limit for large files.",
  glob: "Find file paths by glob pattern.",
  grep: "Search file contents (ripgrep regex, or literal: true). Returns paths, line numbers, previews.",
  write: "Write a file (overwrites; creates parent dirs). Prefer edit for partial changes.",
  webfetch: "Fetch an http(s) URL as markdown (default), text or html.",
  websearch: "Search the web.",
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

export function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null"
  if (Array.isArray(value)) return "[" + value.map(stableStringify).join(",") + "]"
  return "{" + Object.keys(value).sort().filter((k) => value[k] !== undefined).map((k) => JSON.stringify(k) + ":" + stableStringify(value[k])).join(",") + "}"
}

function resultText(result) {
  if (!result || typeof result !== "object") return undefined
  if (result.type === "text" && typeof result.value === "string") return result.value
  if (result.type === "content" && Array.isArray(result.value) && result.value.every((p) => p && p.type === "text"))
    return result.value.map((p) => p.text).join("\n")
  return undefined
}

function resultSize(result) {
  const text = resultText(result)
  if (text !== undefined) return text.length
  try {
    return JSON.stringify(result?.value ?? "").length
  } catch {
    return 0
  }
}

function inputPath(input) {
  if (!input || typeof input !== "object") return undefined
  const p = input.path ?? input.filePath ?? input.file_path
  return typeof p === "string" && p ? p : undefined
}

export function normalizePath(p, base, platform = process.platform) {
  if (!p) return undefined
  const abs = path.isAbsolute(p) ? path.normalize(p) : path.resolve(base || process.cwd(), p)
  return platform === "win32" ? abs.toLowerCase() : abs
}

function sha(text) {
  return createHash("sha1").update(text).digest("hex")
}

function isPlaceholder(text) {
  return typeof text === "string" && text.startsWith(MARK)
}

// ---------------------------------------------------------------------------
// pruning (pure: messages in, new messages out; never mutates the input objects)
// ---------------------------------------------------------------------------

/**
 * Finds what could be pruned. Returns Map<key, action>, where an action is
 * { key, id, kind: "result" | "input", reason, saves, apply }.
 */
export function findCandidates(messages, options = DEFAULTS, base) {
  const o = { ...DEFAULTS, ...options }
  const calls = new Map() // id -> { name, input, order }
  const results = [] // { id, name, result, order }
  let order = 0
  for (const m of messages) {
    if (!m || !Array.isArray(m.content)) continue
    if (m.role === "assistant") {
      for (const p of m.content) if (p?.type === "tool-call" && p.providerExecuted !== true) calls.set(p.id, { name: p.name, input: p.input, order: order++ })
    } else if (m.role === "tool") {
      for (const p of m.content) if (p?.type === "tool-result" && p.providerExecuted !== true) results.push({ id: p.id, name: p.name, result: p.result, order: order++ })
    }
  }
  // The newest `protectRecent` results are never pruned.
  const protectedIds = new Set(results.slice(Math.max(0, results.length - o.protectRecent)).map((r) => r.id))
  const out = new Map()
  const add = (a) => {
    if (!out.has(a.key)) out.set(a.key, a)
  }

  // Later successful modifications per file (by result order).
  const lastWrite = new Map()
  // Newest result order per identical call signature.
  const newestBySig = new Map()
  for (const r of results) {
    const call = calls.get(r.id)
    const name = call?.name ?? r.name
    if (WRITE_TOOLS.has(name) && r.result?.type !== "error") {
      const file = normalizePath(inputPath(call?.input), base)
      if (file) lastWrite.set(file, r.order)
    }
    if (call && DEDUP_TOOLS.has(name) && r.result?.type !== "error") newestBySig.set(name + "\u0000" + stableStringify(call.input), r.order)
  }

  for (const r of results) {
    if (protectedIds.has(r.id)) continue
    const call = calls.get(r.id)
    const name = call?.name ?? r.name
    if (PROTECTED_TOOLS.has(name)) continue
    const text = resultText(r.result)
    if (isPlaceholder(text)) continue
    const size = resultSize(r.result)

    if (o.purgeErrors && r.result?.type === "error" && call && call.input && typeof call.input === "object") {
      let saves = 0
      for (const v of Object.values(call.input)) if (typeof v === "string" && v.length > o.errorInputAboveChars) saves += v.length
      if (saves > 0) add({ key: "input:" + r.id, id: r.id, kind: "input", reason: "error", saves })
      continue
    }
    if (r.result?.type === "error") continue

    if (o.dedup && call && DEDUP_TOOLS.has(name)) {
      const newest = newestBySig.get(name + "\u0000" + stableStringify(call.input))
      if (newest !== undefined && newest > r.order && size > 200) {
        add({ key: "result:" + r.id, id: r.id, kind: "result", reason: "dedup", saves: size, text: `${MARK} Older output of this ${name} call removed: the identical call was repeated later, see the newer result.` })
        continue
      }
    }
    if (o.stale && call && name === "read") {
      const file = normalizePath(inputPath(call.input), base)
      const w = file ? lastWrite.get(file) : undefined
      if (w !== undefined && w > r.order && size > 200) {
        add({ key: "result:" + r.id, id: r.id, kind: "result", reason: "stale", saves: size, text: `${MARK} Older read of ${inputPath(call.input)} removed: the file was modified later. Read it again if you need its current content.` })
        continue
      }
    }
    if (o.trim && TRIM_TOOLS.has(name) && text !== undefined && text.length > o.trimAboveChars) {
      const head = text.slice(0, o.trimKeepHead)
      const tail = text.slice(text.length - o.trimKeepTail)
      const cut = text.length - head.length - tail.length
      const trimmed = `${head}\n${MARK} … ${cut} characters of this older ${name} output removed to keep the context small; re-run the call if you need them …\n${tail}`
      add({ key: "result:" + r.id, id: r.id, kind: "result", reason: "trim", saves: text.length - trimmed.length, text: trimmed })
    }
  }
  return out
}

/** Applies accepted actions, copy-on-write. Unknown ids are ignored. Returns { messages, saved, applied }. */
export function applyActions(messages, actions, options = DEFAULTS) {
  const o = { ...DEFAULTS, ...options }
  if (!actions || actions.size === 0) return { messages, saved: 0, applied: 0 }
  const byResult = new Map()
  const byInput = new Map()
  for (const a of actions.values()) (a.kind === "input" ? byInput : byResult).set(a.id, a)
  let saved = 0
  let applied = 0
  const next = messages.map((m) => {
    if (!m || !Array.isArray(m.content)) return m
    let changed = false
    const content = m.content.map((p) => {
      if (m.role === "tool" && p?.type === "tool-result" && byResult.has(p.id)) {
        const a = byResult.get(p.id)
        const before = resultSize(p.result)
        if (isPlaceholder(resultText(p.result))) return p
        changed = true
        applied++
        saved += Math.max(0, before - a.text.length)
        return { ...p, result: { type: "text", value: a.text } }
      }
      if (m.role === "assistant" && p?.type === "tool-call" && byInput.has(p.id) && p.input && typeof p.input === "object") {
        const input = {}
        let did = false
        for (const [k, v] of Object.entries(p.input)) {
          if (typeof v === "string" && v.length > o.errorInputAboveChars && !isPlaceholder(v)) {
            const note = `${MARK} ${v.length} characters of this failed call's input removed`
            input[k] = note
            saved += v.length - note.length
            did = true
          } else input[k] = v
        }
        if (!did) return p
        changed = true
        applied++
        return { ...p, input }
      }
      return p
    })
    if (!changed) return m
    return rebuild(m, content)
  })
  return { messages: next, saved, applied }
}

// Rebuild a message with new content, keeping its class (OpenCode's own plugins do `new ToolMessage({...m, content})`).
function rebuild(m, content) {
  const { metadata, ...fields } = m
  let copy
  const Ctor = m?.constructor
  if (Ctor && Ctor !== Object) {
    try {
      copy = new Ctor({ ...fields, content })
    } catch {
      copy = undefined
    }
  }
  if (!copy) copy = { ...fields, content }
  if (metadata !== undefined) {
    try {
      Object.defineProperty(copy, "metadata", { value: metadata, enumerable: true, configurable: true, writable: true })
    } catch {}
  }
  return copy
}

/**
 * Cache-aware pruning for one request. `state` is the per-session Map of accepted actions; it only
 * grows, so the pruned prefix stays byte-identical between batches and prompt caching keeps working.
 */
export function pruneRequest(messages, state, options = DEFAULTS, base) {
  const o = { ...DEFAULTS, ...options }
  const candidates = findCandidates(messages, o, base)
  let pending = 0
  for (const [k, a] of candidates) if (!state.has(k)) pending += a.saves
  let batch = false
  if (pending > 0 && pending >= o.minBatchChars) {
    for (const [k, a] of candidates) if (!state.has(k)) state.set(k, a)
    batch = true
  }
  const { messages: next, saved, applied } = applyActions(messages, state, o)
  return { messages: next, saved, applied, pending: batch ? 0 : pending, batch }
}

// ---------------------------------------------------------------------------
// line-range edit (OpenSlimedit port, with a freshness guard)
// ---------------------------------------------------------------------------

export function parseLineRange(text) {
  if (typeof text !== "string") return undefined
  const m = text.match(LINE_RANGE_RE)
  if (!m) return undefined
  const start = parseInt(m[1], 10)
  const end = m[2] ? parseInt(m[2], 10) : start
  return { start, end }
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0
  let n = 0
  for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + 1)) n++
  return n
}

/**
 * Turns a line range into an exact, unique oldString/newString pair. When the selected lines are not
 * unique in the file, neighbouring lines are added to both strings until they are.
 * Works on "\n"-normalised text; OpenCode's edit tool matches CRLF files from "\n" strings.
 */
export function expandLineRange(content, range, newString) {
  const normalized = content.replace(/\r\n/g, "\n")
  const lines = normalized.split("\n")
  const hasFinalNewline = normalized.endsWith("\n")
  const count = hasFinalNewline ? lines.length - 1 : lines.length
  const { start, end } = range
  if (!(start >= 1 && end >= start && end <= count)) throw new Error(`Line range ${start}-${end} is outside the file (it has ${count} lines).`)
  for (let k = 0; ; k++) {
    const s = Math.max(1, start - k)
    const e = Math.min(count, end + k)
    const parts = [...lines.slice(s - 1, start - 1), ...(newString === "" ? [] : [newString]), ...lines.slice(end, e)]
    let oldString = lines.slice(s - 1, e).join("\n")
    let replacement = parts.join("\n")
    // Take the line break with the block so replacing or deleting whole lines leaves no stray blank line.
    if (e < count) {
      oldString += "\n"
      if (parts.length) replacement += "\n"
    } else if (s > 1) {
      oldString = "\n" + oldString
      if (parts.length) replacement = "\n" + replacement
    }
    if (countOccurrences(normalized, oldString) === 1) return { oldString, newString: replacement }
    if (s === 1 && e === count) break
  }
  throw new Error("Could not make the line range unique.")
}

// ---------------------------------------------------------------------------
// plugin
// ---------------------------------------------------------------------------

async function debugLog(record) {
  const file = process.env.OPENCODE_SPEED_LOG
  if (!file) return
  try {
    await appendFile(file, JSON.stringify({ t: new Date().toISOString(), ...record }) + "\n")
  } catch {}
}

export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    const o = { ...DEFAULTS, ...(ctx?.options || {}) }
    if (o.enabled === false || /^(0|off|false)$/i.test(process.env.OPENCODE_SPEED || "")) return
    const base = () => ctx?.location?.directory || process.cwd()

    const sessions = new Map() // sessionID -> { actions: Map, reads: Map<file, sha> }
    const session = (id) => {
      let s = sessions.get(id)
      if (!s) {
        s = { actions: new Map(), reads: new Map(), saved: 0 }
        sessions.set(id, s)
        if (sessions.size > 64) sessions.delete(sessions.keys().next().value)
      }
      return s
    }

    await ctx.session.hook("context", async (event) => {
      if (!pluginEnabled(PLUGIN_ID)) return
      try {
        if (o.lineRangeEdit && event.tools?.edit && typeof event.tools.edit.description === "string" && !event.tools.edit.description.includes("lines:START-END"))
          event.tools.edit.description += EDIT_HINT
        if (o.slimDescriptions && event.tools) for (const [name, text] of Object.entries(SLIM)) if (event.tools[name]) event.tools[name].description = text
        if (!o.prune || !Array.isArray(event.messages)) return
        const s = session(event.sessionID)
        const before = JSON.stringify(event.messages).length
        const r = pruneRequest(event.messages, s.actions, o, base())
        if (r.applied > 0) event.messages = r.messages
        await debugLog({ sessionID: event.sessionID, before, after: before - r.saved, saved: r.saved, applied: r.applied, batch: r.batch, pending: r.pending })
      } catch (error) {
        console.error(`[${PLUGIN_ID}] pruning skipped:`, error)
      }
    })

    if (o.lineRangeEdit) {
      await ctx.tool.hook("execute.after", async (event) => {
        if (!pluginEnabled(PLUGIN_ID)) return
        try {
          const file = normalizePath(inputPath(event.input), base())
          if (!file) return
          const s = session(event.sessionID)
          if (event.tool === "read" && event.status === "completed") {
            try {
              s.reads.set(file, sha(await readFile(file, "utf8")))
            } catch {
              s.reads.delete(file) // directory, image, missing ...
            }
          } else if (WRITE_TOOLS.has(event.tool)) s.reads.delete(file) // line numbers the agent saw are stale now
        } catch {}
      })

      await ctx.tool.hook("execute.before", async (event) => {
        if (event.tool !== "edit" || !pluginEnabled(PLUGIN_ID)) return
        const input = event.input
        if (!input || typeof input !== "object") return
        const range = parseLineRange(input.oldString)
        if (!range) return
        const shown = inputPath(input)
        const file = normalizePath(shown, base())
        if (!file) return
        let content
        try {
          content = await readFile(file, "utf8")
        } catch {
          return // let the edit tool report the missing file
        }
        const seen = session(event.sessionID).reads.get(file)
        if (!seen || seen !== sha(content))
          throw new Error(`oldString "${input.oldString}" uses line numbers, but ${shown} changed since your last Read of it (or was not read in this session). Read the file again, then retry with fresh line numbers or exact text.`)
        const expanded = expandLineRange(content, range, typeof input.newString === "string" ? input.newString : "")
        input.oldString = expanded.oldString
        input.newString = expanded.newString
        await debugLog({ sessionID: event.sessionID, lineRange: `${range.start}-${range.end}`, file: shown })
      })
    }

    return () => sessions.clear()
  },
}
