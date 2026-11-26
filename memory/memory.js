// opencode-simple-memory: selective, persistent cross-session memory for OpenCode 2.x
//
// A single-file OpenCode 2 port of the memory model from true-mem by rizal72
// (https://github.com/rizal72/true-mem, MIT): one local SQLite store, global and per-project scope,
// memory classifications (constraint / preference / decision / learning / procedural / semantic),
// explicit "remember this" capture, Jaccard-based reconsolidation (duplicate / conflict / complement)
// and tiered, budgeted injection. Rewritten from scratch for the OpenCode 2 plugin API.
//
// Install: copy this one file into ~/.config/opencode/plugins/ (or <project>/.opencode/plugins/)
// and restart OpenCode. No npm install, no build step, no server, no API key.
//
// OpenCode 2 contract used here (verified against @opencode/cli 2.4.2):
//   export default { id, setup(ctx) }   <- what Plugin.define() returns (it is an identity helper)
//   ctx.tool.transform(editor => editor.add({ name, description, input: <JSON Schema>, execute }))
//   ctx.session.hook("context", e => e.system.push({ type: "text", text }))   <- every model request
//   ctx.session.hook("prompt",  e => e.prompt.text)                          <- user prompt admission
//
// Storage: SQLite via the runtime's built-in driver (bun:sqlite inside OpenCode, node:sqlite under
// Node 22.5+ for tests), FTS5 full-text search when available, and a read-only MEMORY.md mirror.

import os from "node:os"
import path from "node:path"
import { existsSync, mkdirSync, writeFileSync, renameSync, rmSync } from "node:fs"
import { createHash, randomUUID } from "node:crypto"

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


const PLUGIN_ID = "simple-memory"

export const CLASSIFICATIONS = ["constraint", "preference", "decision", "learning", "procedural", "semantic"]
// true-mem: user-level classifications follow you everywhere, the rest belong to the project.
const GLOBAL_BY_DEFAULT = new Set(["constraint", "preference", "learning", "procedural"])
// Injection tiers (true-mem): constraints first, then preferences/decisions, then the rest.
const TIER = { constraint: 0, preference: 1, decision: 1, learning: 2, procedural: 2, semantic: 3 }
// true-mem reconsolidation thresholds for Jaccard word overlap.
const DUPLICATE = 0.85
const CONFLICT = 0.7

const DEFAULTS = { maxChars: 6000, maxMemories: 30, maxConstraints: 10, autoCapture: true, mirror: true, recall: true, recallLimit: 5, nudge: true }

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/** Mirrors OpenCode's own config dir: OPENCODE_CONFIG_DIR, XDG_CONFIG_HOME/opencode, else ~/.config/opencode (Windows too). */
export function opencodeConfigDir(env = process.env) {
  if (env.OPENCODE_CONFIG_DIR) return path.resolve(env.OPENCODE_CONFIG_DIR)
  if (env.XDG_CONFIG_HOME) return path.join(env.XDG_CONFIG_HOME, "opencode")
  return path.join(os.homedir(), ".config", "opencode")
}

export function memoryDir(options = {}, env = process.env) {
  const dir = options.dir || env.OPENCODE_MEMORY_DIR
  return dir ? path.resolve(String(dir)) : path.join(opencodeConfigDir(env), "memory")
}

function usableProjectDir(dir) {
  if (!dir || typeof dir !== "string") return false
  const resolved = path.resolve(dir)
  if (path.parse(resolved).root === resolved) return false // "/" or "C:\" is not a project
  if (resolved === path.resolve(os.homedir())) return false // neither is the home folder
  return true
}

/** Project key from the plugin location: the project root (git root), else the working directory. */
export function resolveProject(location, cwd = process.cwd()) {
  const dir = [location?.project?.directory, location?.directory, cwd].find(usableProjectDir)
  if (!dir) return undefined
  const resolved = path.resolve(dir)
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

// ---------------------------------------------------------------------------
// SQLite (runtime built-in driver, no native addons)
// ---------------------------------------------------------------------------

async function openSqlite(file) {
  if (typeof globalThis.Bun !== "undefined") {
    const { Database } = await import("bun:sqlite")
    const db = new Database(file, { create: true })
    return {
      exec: (sql) => db.exec(sql),
      all: (sql, ...p) => db.prepare(sql).all(...p),
      get: (sql, ...p) => db.prepare(sql).get(...p) ?? undefined,
      run: (sql, ...p) => db.prepare(sql).run(...p),
      close: () => db.close(),
    }
  }
  const { DatabaseSync } = await import("node:sqlite")
  const db = new DatabaseSync(file)
  return {
    exec: (sql) => db.exec(sql),
    all: (sql, ...p) => db.prepare(sql).all(...p),
    get: (sql, ...p) => db.prepare(sql).get(...p) ?? undefined,
    run: (sql, ...p) => db.prepare(sql).run(...p),
    close: () => db.close(),
  }
}

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

const WORD_RE = /[\p{L}\p{N}_]+/gu
const BOUNDARY = "(?:(?<=[\\p{L}\\p{N}_])(?![\\p{L}\\p{N}_])|(?<![\\p{L}\\p{N}_])(?=[\\p{L}\\p{N}_]))"
/** Case-insensitive regex whose \\b is Unicode-aware, so Czech words like "nezapomeň" match correctly. */
function u(re) {
  return new RegExp(re.source.replaceAll("\\b", BOUNDARY), "iu")
}

function fold(text) {
  return String(text).normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
}

export function words(text) {
  return new Set((fold(text).match(WORD_RE) || []).filter((w) => w.length > 1))
}

/** Jaccard word overlap, as in true-mem's default similarity mode. */
export function jaccard(a, b) {
  const A = words(a)
  const B = words(b)
  if (!A.size && !B.size) return 1
  let both = 0
  for (const w of A) if (B.has(w)) both++
  return both / (A.size + B.size - both)
}

function hash(text) {
  return createHash("sha256").update(fold(text).replace(/\s+/g, " ").trim()).digest("hex")
}

function cleanContent(text) {
  return String(text ?? "").replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n").trim()
}

function normalizeTags(tags) {
  if (tags === undefined || tags === null) return []
  const list = Array.isArray(tags) ? tags : String(tags).split(",")
  const out = []
  for (const t of list) {
    const tag = fold(t).trim().replace(/^#/, "").replace(/[^\p{L}\p{N}_-]+/gu, "-").replace(/^-+|-+$/g, "")
    if (tag && !out.includes(tag)) out.push(tag)
  }
  return out.slice(0, 10)
}

const SECRET_RE =
  /(sk-[A-Za-z0-9_-]{20,}|sk-ant-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|glpat-[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|hooks\.slack\.com\/services\/)/

export function looksLikeSecret(text) {
  return SECRET_RE.test(String(text))
}

// ---------------------------------------------------------------------------
// Classification and explicit-intent capture (heuristics adapted from true-mem)
// ---------------------------------------------------------------------------

const CLASS_PATTERNS = [
  ["constraint", u(/\b(never|always|must(?:n't| not)?|do not|don't|mustn't|forbidden|nikdy|vždy|vzdy|nesmíš|nesmis|musíš|musis|zakázané|nikdy ne)\b/i)],
  ["preference", u(/\b(i prefer|prefers?|preferred|likes?|i like|i (?:want|use)|my favou?rite|i'd rather|preferuj[iu]|mám rád|mam rad|chci|používám|pouzivam|radši|radsi)\b/i)],
  ["decision", u(/\b(we decided|decided|we(?:'ll| will)? use|going with|we chose|chose|rozhodli jsme|rozhodl jsem|budeme používat|používáme|pouzivame|zvolili jsme)\b/i)],
  ["procedural", u(/\b(deploys? (?:with|using|via)|(?:build|test|run) (?:it )?with|to (?:deploy|release|build|run|test|install)|run `|steps?:|postup|nasazení|nasazeni|nasazujeme|nasazuj|deployujeme|spusť|spust)\b/i)],
  ["learning", u(/\b(learned|turns out|gotcha|lesson|pozor na|zjistil jsem|ukázalo se)\b/i)],
]

export function classify(text) {
  for (const [name, re] of CLASS_PATTERNS) if (re.test(text)) return name
  return "semantic"
}

const PROJECT_HINT = u(/\b(in this (?:project|repo(?:sitory)?)|for this (?:project|repo(?:sitory)?)|in this codebase|v tomto projektu|v tomhle projektu|pro tento projekt|pro tenhle projekt|v tomhle repu|v tomto repozitáři)\b/i)
const GLOBAL_HINT = u(/\b(globally|in (?:all|every) projects?|everywhere|always for me|všude|vsude|ve všech projektech|ve vsech projektech|globálně|globalne)\b/i)

// "remember that ...", "zapamatuj si, že ...", plus the main languages true-mem covers.
const EXPLICIT_MARKERS = [
  /\bremember(?:\s+\w+){0,3}?\s+(?:that|this|to)\b[:,]?\s*/i,
  /\b(?:please\s+)?remember[:,]\s*/i,
  /\bdon'?t forget(?:\s+(?:that|to))?\b[:,]?\s*/i,
  /\bkeep in mind(?:\s+that)?\b[:,]?\s*/i,
  /\bnever forget(?:\s+that)?\b[:,]?\s*/i,
  /\b(?:save|store|add) (?:this |that )?(?:to|in(?:to)?) (?:your )?memory\b[:,]?\s*/i,
  /\bzapamatuj(?:te)? si(?:\s*,?\s*že)?\b[:,]?\s*/i,
  /\bpamatuj(?:te)? si(?:\s*,?\s*že)?\b[:,]?\s*/i,
  /\bnezapomeň(?:te)?(?:\s*,?\s*že)?\b[:,]?\s*/i,
  /\bměj(?:te)? na paměti(?:\s*,?\s*že)?\b[:,]?\s*/i,
  /\b(?:ulož|zapiš|poznamenej)(?:te)? si(?:\s+do paměti)?(?:\s*,?\s*že)?\b[:,]?\s*/i,
  /\bzapamätaj si(?:\s*,?\s*že)?\b[:,]?\s*/i,
  /\bmerk dir(?:\s*,?\s*dass)?\b[:,]?\s*/i,
  /\bvergiss nicht(?:\s*,?\s*dass)?\b[:,]?\s*/i,
  /\brecuerda(?:\s+que)?\b[:,]?\s*/i,
  /\bsouviens-toi(?:\s+que)?\b[:,]?\s*/i,
  /\bricorda(?:ti)?(?:\s+che)?\b[:,]?\s*/i,
  /\bzapamiętaj(?:\s+to)?(?:\s*,?\s*że)?\b[:,]?\s*/i,
].map(u)

/**
 * Detects an explicit request to remember something in a user prompt and isolates the fact.
 * Selective by design: questions, long pastes and code are ignored; only the text after the marker is kept.
 */
export function extractExplicit(text) {
  const raw = String(text ?? "")
  if (!raw.trim() || raw.length > 4000) return undefined
  const prose = raw.replace(/```[\s\S]*?```/g, " ") // ignore fenced code
  let best
  for (const re of EXPLICIT_MARKERS) {
    const m = re.exec(prose)
    if (m && (!best || m.index < best.index)) best = { index: m.index, end: m.index + m[0].length }
  }
  if (!best) return undefined
  // "do you remember that ...?" is a question, not an instruction.
  const sentenceStart = Math.max(prose.lastIndexOf("\n", best.index), prose.lastIndexOf(". ", best.index), -1) + 1
  const lead = prose.slice(sentenceStart, best.index).toLowerCase()
  if (u(/\b(do|did|can|could|will|would|pamatuješ|pamatujes|víš|vis)\b/).test(lead)) return undefined
  let fact = prose.slice(best.end)
  // keep up to the end of the paragraph, at most ~3 sentences / 500 chars
  fact = fact.split(/\n\s*\n/)[0]
  const sentences = fact.match(/[^.!?\n]+[.!?]?/g) || []
  fact = sentences.slice(0, 3).join(" ").replace(/\s+/g, " ").trim()
  fact = fact.replace(u(/^(?:that|že|ze|dass|que|che)\b\s*/), "").replace(/^[,:;\-\s]+/, "").trim()
  if (fact.length < 8 || fact.endsWith("?")) return undefined
  if (fact.length > 500) fact = fact.slice(0, 497).trimEnd() + "..."
  fact = fact.charAt(0).toUpperCase() + fact.slice(1)
  const scope = PROJECT_HINT.test(raw) ? "project" : GLOBAL_HINT.test(raw) ? "global" : undefined
  return { content: fact, classification: classify(fact), scope }
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('global', 'project')),
  project TEXT,
  classification TEXT NOT NULL,
  content TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '',
  importance INTEGER NOT NULL DEFAULT 3,
  frequency INTEGER NOT NULL DEFAULT 1,
  content_hash TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'tool',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope, project);
CREATE INDEX IF NOT EXISTS idx_memories_hash ON memories(content_hash);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`

function rowToMemory(r) {
  return {
    id: r.id,
    scope: r.scope,
    project: r.project ?? undefined,
    classification: r.classification,
    content: r.content,
    tags: r.tags ? r.tags.split(",").filter(Boolean) : [],
    importance: Number(r.importance),
    frequency: Number(r.frequency),
    source: r.source,
    created: r.created_at,
    updated: r.updated_at,
  }
}

function clampImportance(value, fallback) {
  const n = Math.round(Number(value))
  return Number.isFinite(n) ? Math.min(5, Math.max(1, n)) : fallback
}

export function createStore({ dir, project, mirror = true } = {}) {
  const directory = dir || memoryDir()
  const file = path.join(directory, "memory.db")
  const mirrorFile = path.join(directory, "MEMORY.md")
  let db
  let fts = false
  let opening

  async function open(create) {
    if (db) return db
    if (!create && !existsSync(file)) return undefined // never create files just to read nothing
    if (!opening) {
      opening = (async () => {
        mkdirSync(directory, { recursive: true })
        const conn = await openSqlite(file)
        conn.exec("PRAGMA busy_timeout = 5000")
        try {
          conn.exec("PRAGMA journal_mode = WAL")
        } catch {}
        conn.exec(SCHEMA)
        try {
          conn.exec(
            "CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(id UNINDEXED, content, tags, tokenize = 'unicode61 remove_diacritics 2')",
          )
          fts = true
        } catch {
          fts = false // SQLite without FTS5: fall back to LIKE search
        }
        db = conn
        return conn
      })().finally(() => (opening = undefined))
    }
    return opening
  }

  function ftsSync(conn, id) {
    if (!fts) return
    conn.run("DELETE FROM memories_fts WHERE id = ?", id)
    const row = conn.get("SELECT id, content, tags FROM memories WHERE id = ?", id)
    if (row) conn.run("INSERT INTO memories_fts (id, content, tags) VALUES (?, ?, ?)", row.id, row.content, row.tags)
  }

  function tx(conn, fn) {
    conn.exec("BEGIN IMMEDIATE")
    try {
      const result = fn()
      conn.exec("COMMIT")
      return result
    } catch (error) {
      try {
        conn.exec("ROLLBACK")
      } catch {}
      throw error
    }
  }

  function visibleWhere(scope, a = "") {
    if (scope === "global") return { sql: `${a}scope = 'global'`, params: [] }
    if (scope === "project") {
      if (!project) throw new Error("Project memory is unavailable: OpenCode is not running inside a project directory.")
      return { sql: `${a}scope = 'project' AND ${a}project = ?`, params: [project] }
    }
    if (scope && scope !== "all") throw new Error(`Unknown scope "${scope}". Use "global", "project" or "all".`)
    return project
      ? { sql: `(${a}scope = 'global' OR (${a}scope = 'project' AND ${a}project = ?))`, params: [project] }
      : { sql: `${a}scope = 'global'`, params: [] }
  }

  function resolveScope(scope, classification) {
    if (scope === "project" || scope === "global") {
      if (scope === "project" && !project)
        throw new Error("Project memory is unavailable: OpenCode is not running inside a project directory.")
      return scope
    }
    if (scope !== undefined && scope !== null && scope !== "")
      throw new Error(`Unknown scope "${scope}". Use "global" or "project".`)
    return project && !GLOBAL_BY_DEFAULT.has(classification) ? "project" : "global"
  }

  function writeMirror(conn) {
    if (!mirror) return
    try {
      const rows = conn.all("SELECT * FROM memories ORDER BY scope, project, classification, importance DESC, created_at").map(rowToMemory)
      const groups = new Map()
      for (const m of rows) {
        const key = m.scope === "global" ? "Global" : `Project: ${m.project}`
        if (!groups.has(key)) groups.set(key, [])
        groups.get(key).push(m)
      }
      const out = [
        "# OpenCode memory (read-only mirror)",
        "",
        "<!-- Generated by opencode-simple-memory from memory.db after every change. Edits here are NOT read back;",
        "     use the memory_* tools (or ask the agent) to change memories. -->",
        "",
      ]
      for (const [key, list] of groups) {
        out.push(`## ${key}`, "")
        for (const m of list) {
          const tags = m.tags.length ? ` #${m.tags.join(" #")}` : ""
          out.push(`- **${m.classification}** (importance ${m.importance}, id \`${m.id}\`)${tags}: ${m.content.replace(/\n+/g, " ")}`)
        }
        out.push("")
      }
      const text = out.join("\n").replace(/\n/g, process.platform === "win32" ? "\r\n" : "\n")
      const tmp = `${mirrorFile}.${process.pid}.tmp`
      writeFileSync(tmp, text, "utf8")
      try {
        renameSync(tmp, mirrorFile)
      } catch {
        rmSync(tmp, { force: true })
        writeFileSync(mirrorFile, text, "utf8") // Windows: target held open by an editor
      }
    } catch (error) {
      console.error(`[${PLUGIN_ID}] could not write MEMORY.md mirror:`, error)
    }
  }

  return {
    file,
    mirrorFile,
    project,
    get fts() {
      return fts
    },

    /** Saves a memory with true-mem style reconsolidation. Returns { action, memory, replaced? }. */
    async add({ content, classification, importance, tags, scope, source = "tool" }) {
      const text = cleanContent(content)
      if (!text) throw new Error("memory_add needs non-empty content.")
      if (text.length > 2000) throw new Error("Memory is too long (max 2000 characters). Save the durable fact, not the whole conversation.")
      if (looksLikeSecret(text)) throw new Error("Refusing to store something that looks like a secret (API key, token or private key).")
      const kind = CLASSIFICATIONS.includes(classification) ? classification : classify(text)
      const where = resolveScope(scope, kind)
      const proj = where === "project" ? project : null
      const imp = clampImportance(importance, source === "explicit" ? 4 : 3)
      const tagList = normalizeTags(tags)
      const now = new Date().toISOString()
      const conn = await open(true)
      const result = tx(conn, () => {
        const peers = conn
          .all("SELECT * FROM memories WHERE scope = ? AND project IS ?", where, proj)
          .map(rowToMemory)
        const h = hash(text)
        let best
        for (const m of peers) {
          const sim = hash(m.content) === h ? 1 : jaccard(m.content, text)
          if (!best || sim > best.sim) best = { m, sim }
        }
        const mergedTags = (m) => normalizeTags([...m.tags, ...tagList]).join(",")
        if (best && best.sim >= DUPLICATE) {
          const m = best.m
          conn.run(
            "UPDATE memories SET frequency = frequency + 1, importance = MAX(importance, ?), tags = ?, updated_at = ? WHERE id = ?",
            imp, mergedTags(m), now, m.id,
          )
          ftsSync(conn, m.id)
          return { action: "duplicate", id: m.id }
        }
        if (best && best.sim >= CONFLICT && best.m.classification === kind) {
          // Newer wins: the fact was restated differently, so replace the old wording.
          const m = best.m
          conn.run(
            "UPDATE memories SET content = ?, content_hash = ?, importance = MAX(importance, ?), tags = ?, frequency = frequency + 1, updated_at = ? WHERE id = ?",
            text, h, imp, mergedTags(m), now, m.id,
          )
          ftsSync(conn, m.id)
          return { action: "updated", id: m.id, previous: m.content }
        }
        let id = randomUUID().replace(/-/g, "").slice(0, 8)
        while (conn.get("SELECT 1 AS x FROM memories WHERE id = ?", id)) id = randomUUID().replace(/-/g, "").slice(0, 8)
        conn.run(
          "INSERT INTO memories (id, scope, project, classification, content, tags, importance, frequency, content_hash, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)",
          id, where, proj, kind, text, tagList.join(","), imp, h, source, now, now,
        )
        ftsSync(conn, id)
        return { action: "created", id }
      })
      writeMirror(conn)
      const memory = rowToMemory(conn.get("SELECT * FROM memories WHERE id = ?", result.id))
      return { ...result, memory }
    },

    async get(id) {
      const conn = await open(false)
      if (!conn) return undefined
      const where = visibleWhere("all")
      const row = conn.get(`SELECT * FROM memories WHERE id = ? AND ${where.sql}`, String(id ?? "").trim(), ...where.params)
      return row ? rowToMemory(row) : undefined
    },

    async list({ scope, classification, limit = 50 } = {}) {
      const conn = await open(false)
      if (!conn) return []
      const where = visibleWhere(scope)
      const params = [...where.params]
      let sql = `SELECT * FROM memories WHERE ${where.sql}`
      if (classification) {
        sql += " AND classification = ?"
        params.push(classification)
      }
      sql += " ORDER BY importance DESC, frequency DESC, updated_at DESC LIMIT ?"
      params.push(Math.max(1, Math.min(500, Number(limit) || 50)))
      return conn.all(sql, ...params).map(rowToMemory)
    },

    async search({ query, scope, limit = 10 } = {}) {
      const conn = await open(false)
      if (!conn) return []
      const where = visibleWhere(scope)
      const aliased = visibleWhere(scope, "m.")
      const max = Math.max(1, Math.min(100, Number(limit) || 10))
      const terms = [...words(query)]
      if (!terms.length) return this.list({ scope, limit: max })
      if (fts) {
        const quoted = terms.map((t) => `"${t.replace(/"/g, "")}"*`)
        const run = (match) =>
          conn
            .all(
              `SELECT m.* FROM memories_fts f JOIN memories m ON m.id = f.id WHERE memories_fts MATCH ? AND ${aliased.sql} ORDER BY bm25(memories_fts), m.importance DESC LIMIT ?`,
              match, ...where.params, max,
            )
            .map(rowToMemory)
        const all = run(quoted.join(" AND "))
        if (all.length || terms.length === 1) return all
        return run(quoted.join(" OR ")) // nothing matches every word: fall back to any word
      }
      const rows = conn.all(`SELECT * FROM memories WHERE ${where.sql}`, ...where.params).map(rowToMemory)
      return rows
        .map((m) => {
          const hay = words(`${m.content} ${m.tags.join(" ")}`)
          return { m, score: terms.filter((t) => [...hay].some((w) => w.startsWith(t))).length }
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score || b.m.importance - a.m.importance)
        .slice(0, max)
        .map((x) => x.m)
    },

    async update({ id, content, classification, importance, tags, scope }) {
      const current = await this.get(id)
      if (!current) return undefined
      const conn = await open(true)
      const text = content !== undefined ? cleanContent(content) : current.content
      if (!text) throw new Error("Content cannot be empty.")
      if (looksLikeSecret(text)) throw new Error("Refusing to store something that looks like a secret (API key, token or private key).")
      const kind = CLASSIFICATIONS.includes(classification) ? classification : current.classification
      const where = scope ? resolveScope(scope, kind) : current.scope
      const proj = where === "project" ? project : null
      tx(conn, () => {
        conn.run(
          "UPDATE memories SET content = ?, content_hash = ?, classification = ?, importance = ?, tags = ?, scope = ?, project = ?, updated_at = ? WHERE id = ?",
          text, hash(text), kind, clampImportance(importance, current.importance),
          (tags !== undefined ? normalizeTags(tags) : current.tags).join(","), where, proj, new Date().toISOString(), current.id,
        )
        ftsSync(conn, current.id)
      })
      writeMirror(conn)
      return this.get(current.id)
    },

    async forget(id) {
      const current = await this.get(id)
      if (!current) return undefined
      const conn = await open(true)
      tx(conn, () => {
        conn.run("DELETE FROM memories WHERE id = ?", current.id)
        if (fts) conn.run("DELETE FROM memories_fts WHERE id = ?", current.id)
      })
      writeMirror(conn)
      return current
    },

    close() {
      db?.close()
      db = undefined
    },
  }
}

// ---------------------------------------------------------------------------
// Injection (true-mem tiers, deterministic so the provider prompt cache keeps working)
// ---------------------------------------------------------------------------

function line(m) {
  const body = m.content.replace(/\s*\n\s*/g, " ")
  return `- [${m.classification}] ${body} (id: ${m.id})`
}

// ---------------------------------------------------------------------------
// Prompt-driven recall (automatic): pick memories relevant to the user's latest message
// ---------------------------------------------------------------------------

const STOP = new Set(("the and for with that this from into have has was were are you your our can could would should will " +
  "please pls just also then than what when where which how why who not but all any some its it's let lets make fix find " +
  "bug bugs issue error code file files function method class repo project app part help need want use using add new " +
  "je jsem jsi jsme jste jsou byl byla bylo by bych aby ale ani nebo pro pri při ktery který ktera která které co jak kde " +
  "kdy proc proč tak take také jen uz už ted teď prosim prosím najdi oprav udelej udělej pridej přidej chci muzes můžeš " +
  "tento tato toto tady tam neco něco nejak nějak v ve na do od za se si to ten ta").split(" "))

/** Up to `max` distinctive search terms from a prompt (identifiers kept, stop words dropped). */
export function promptTerms(text, max = 8) {
  const raw = String(text ?? "").replace(/```[\s\S]*?```/g, " ").slice(0, 4000)
  const out = []
  for (const w of words(raw)) {
    if (w.length < 3 || STOP.has(w) || /^\d+$/.test(w)) continue
    out.push(w)
    if (out.length >= max) break
  }
  return out
}

const DURABLE_HINT = u(/\b(?:from now on|going forward|always|never|we decided|we agreed|the rule is|convention is|odted|odteď|vzdy|vždy|nikdy|rozhodli jsme|dohodli jsme|pravidlo je)\b/)

/** True when a message states a lasting rule/decision that is not already an explicit "remember" request. */
export function looksDurable(text) {
  const t = String(text ?? "")
  if (!t.trim() || t.length > 2000 || extractExplicit(t)) return false
  return DURABLE_HINT.test(t.replace(/```[\s\S]*?```/g, " "))
}

/** Latest user text from a session request's messages (fallback when the prompt hook did not run). */
export function lastUserText(messages) {
  if (!Array.isArray(messages)) return ""
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m?.role !== "user") continue
    if (typeof m.content === "string") return m.content
    if (Array.isArray(m.content)) return m.content.filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text).join("\n")
  }
  return ""
}

export async function buildContext(store, options = {}) {
  const { maxChars, maxMemories, maxConstraints, recall, recallLimit } = { ...DEFAULTS, ...options }
  const prompt = typeof options.prompt === "string" ? options.prompt : ""
  const nudge = options.nudge !== false && prompt && looksDurable(prompt)
  const all = await store.list({ scope: "all", limit: 500 })
  if (!all.length) {
    if (!nudge) return ""
    return "<persistent_memory source=\"opencode-simple-memory\">\nThe user's latest message states a lasting rule or decision. If it is durable (not a one-off), save it with memory_add.\n</persistent_memory>"
  }
  const ranked = [...all].sort(
    (a, b) =>
      TIER[a.classification] - TIER[b.classification] ||
      b.importance - a.importance ||
      b.frequency - a.frequency ||
      String(b.updated).localeCompare(String(a.updated)),
  )
  const picked = []
  let constraints = 0
  let used = 0
  for (const m of ranked) {
    if (picked.length >= maxMemories) break
    if (m.classification === "constraint" && ++constraints > maxConstraints) continue
    const l = line(m)
    if (used + l.length + 1 > maxChars) continue
    picked.push(m)
    used += l.length + 1
  }
  // Automatic recall: memories that match the user's latest message but did not make the always-on cut.
  let relevant = []
  if (recall !== false && prompt && picked.length < all.length) {
    const terms = promptTerms(prompt)
    if (terms.length) {
      const shown = new Set(picked.map((m) => m.id))
      const hits = await store.search({ query: terms.join(" "), scope: "all", limit: (recallLimit || 5) * 2 }).catch(() => [])
      let budget = Math.max(600, Math.floor(maxChars / 4))
      for (const m of hits) {
        if (shown.has(m.id) || relevant.length >= (recallLimit || 5)) continue
        const l = line(m)
        if (l.length + 1 > budget) continue
        budget -= l.length + 1
        relevant.push(m)
        shown.add(m.id)
      }
    }
  }
  const global = picked.filter((m) => m.scope === "global")
  const project = picked.filter((m) => m.scope === "project")
  const parts = [
    "<persistent_memory source=\"opencode-simple-memory\">",
    "Important facts the user asked you to remember in earlier sessions. Follow constraints and preferences; prefer project memories over global ones when they conflict.",
    "Save only durable, important information with memory_add (explicit requests to remember, stable preferences, project decisions, hard-won lessons). Never save chatter, one-off task details or secrets. Fix outdated entries with memory_update or memory_forget.",
  ]
  if (project.length) parts.push("", `## Project memory (${store.project})`, ...project.map(line))
  if (global.length) parts.push("", "## Global memory", ...global.map(line))
  if (relevant.length) parts.push("", "## Recalled for this request (matched your latest message)", ...relevant.map(line))
  const omitted = all.length - picked.length - relevant.length
  if (omitted > 0) parts.push("", `(${omitted} lower-priority memories not shown; use memory_search to find them.)`)
  if (nudge) parts.push("", "The user's latest message states a lasting rule or decision. If it is durable (not a one-off), save it with memory_add.")
  parts.push("</persistent_memory>")
  return parts.join("\n")
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

function describe(m) {
  const tags = m.tags.length ? `\ntags: ${m.tags.join(", ")}` : ""
  const where = m.scope === "project" ? `project (${m.project})` : "global"
  return `id: ${m.id}\nscope: ${where}\nclassification: ${m.classification}\nimportance: ${m.importance}\ntimes saved: ${m.frequency}\nupdated: ${m.updated}${tags}\n\n${m.content}`
}

const listLine = (m) => `- ${m.id} [${m.scope}/${m.classification}, importance ${m.importance}] ${m.content.replace(/\s*\n\s*/g, " ").slice(0, 160)}`

const props = {
  scopeWrite: {
    type: "string",
    enum: ["global", "project"],
    description:
      'Where to keep it. "global" = every project (default for preferences, constraints, learnings, procedures); "project" = this repository only (default for decisions and facts about the codebase).',
  },
  scopeRead: { type: "string", enum: ["global", "project", "all"], description: 'Which memories to read (default "all": global + this project).' },
  classification: {
    type: "string",
    enum: CLASSIFICATIONS,
    description:
      "constraint = hard rule (always/never); preference = how the user likes things; decision = choice made for the project; learning = lesson/gotcha; procedural = how to do something; semantic = other durable fact. Guessed from the text when omitted.",
  },
  importance: { type: "integer", minimum: 1, maximum: 5, description: "1 (minor) to 5 (critical). Default 3; 4 when the user explicitly asked you to remember it." },
  tags: { type: "array", items: { type: "string" }, description: "Optional short tags." },
}

export function defineTools(store) {
  return [
    {
      name: "memory_add",
      description:
        "Save ONE durable, important fact to persistent memory so future sessions know it. Use it when the user asks you to remember something, states a lasting preference or rule, or the project makes a decision worth keeping. " +
        "Do NOT save chatter, temporary task state, things obvious from the code, or secrets. Write a short, self-contained sentence. Near-duplicates are merged automatically.",
      input: {
        type: "object",
        properties: {
          content: { type: "string", description: "The fact, as one short self-contained statement." },
          classification: props.classification,
          importance: props.importance,
          tags: props.tags,
          scope: props.scopeWrite,
        },
        required: ["content"],
        additionalProperties: false,
      },
      async execute(input) {
        const r = await store.add({ ...(input || {}), source: "tool" })
        const verb = { created: "Saved new", duplicate: "Already remembered; reinforced", updated: "Updated existing" }[r.action]
        const prev = r.previous ? `\nprevious wording: ${r.previous}` : ""
        return { content: `${verb} memory ${r.memory.id} (${r.memory.scope}/${r.memory.classification}).${prev}` }
      },
    },
    {
      name: "memory_search",
      description: "Full-text search of persistent memory (global + this project). Use it before asking the user something they may have told you before.",
      input: {
        type: "object",
        properties: {
          query: { type: "string", description: "Words to look for." },
          scope: props.scopeRead,
          limit: { type: "integer", minimum: 1, maximum: 50, description: "Max results (default 10)." },
        },
        required: ["query"],
        additionalProperties: false,
      },
      async execute(input) {
        const found = await store.search(input || {})
        if (!found.length) return { content: `No memories match "${input?.query}".` }
        return { content: found.map(listLine).join("\n") }
      },
    },
    {
      name: "memory_list",
      description: "List saved memories, most important first. Optionally filter by scope or classification.",
      input: {
        type: "object",
        properties: {
          scope: props.scopeRead,
          classification: props.classification,
          limit: { type: "integer", minimum: 1, maximum: 200, description: "Max entries (default 50)." },
        },
        additionalProperties: false,
      },
      async execute(input) {
        const list = await store.list(input || {})
        if (!list.length) return { content: "No memories saved yet." }
        return { content: `${list.length} memories:\n${list.map(listLine).join("\n")}` }
      },
    },
    {
      name: "memory_get",
      description: "Read one memory in full by id.",
      input: {
        type: "object",
        properties: { id: { type: "string", description: "Memory id, e.g. \"3f9a2c1b\"." } },
        required: ["id"],
        additionalProperties: false,
      },
      async execute(input) {
        const m = await store.get(input?.id)
        return { content: m ? describe(m) : `No memory with id "${input?.id}".` }
      },
    },
    {
      name: "memory_update",
      description: "Correct or refine an existing memory (wording, classification, importance, tags or scope). Use it when a remembered fact changed.",
      input: {
        type: "object",
        properties: {
          id: { type: "string", description: "Memory id." },
          content: { type: "string", description: "New wording." },
          classification: props.classification,
          importance: props.importance,
          tags: props.tags,
          scope: props.scopeWrite,
        },
        required: ["id"],
        additionalProperties: false,
      },
      async execute(input) {
        const m = await store.update(input || {})
        return { content: m ? `Updated memory ${m.id}.\n\n${describe(m)}` : `No memory with id "${input?.id}".` }
      },
    },
    {
      name: "memory_forget",
      description: "Delete a memory that is wrong, outdated, or that the user asked you to forget.",
      input: {
        type: "object",
        properties: { id: { type: "string", description: "Memory id." } },
        required: ["id"],
        additionalProperties: false,
      },
      async execute(input) {
        const m = await store.forget(input?.id)
        return { content: m ? `Forgot memory ${m.id}: ${m.content}` : `No memory with id "${input?.id}".` }
      },
    },
  ]
}

// ---------------------------------------------------------------------------
// Plugin (OpenCode 2.x: default export { id, setup }, the shape Plugin.define returns)
// ---------------------------------------------------------------------------

export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    const options = { ...DEFAULTS, ...(ctx?.options || {}) }
    const store = createStore({
      dir: memoryDir(options),
      project: options.projectMemory === false ? undefined : resolveProject(ctx?.location),
      mirror: options.mirror !== false,
    })

    const TOOL_NAMES = defineTools(store).map((t) => t.name)
    await ctx.tool.transform((editor) => {
      // codemode: false keeps the tools on the model's native tool list (Code Mode is the default otherwise).
      for (const tool of gateTools(PLUGIN_ID, defineTools(store))) editor.add({ ...tool, options: { codemode: false } })
    })

    // Latest user prompt per session, so recall follows what the user is asking about right now.
    const prompts = new Map()

    // Every agent-loop model request: inject the important memories + the ones relevant to the latest prompt.
    await ctx.session.hook("context", async (event) => {
      if (!pluginEnabled(PLUGIN_ID)) return hideTools(event, TOOL_NAMES)
      try {
        const prompt = prompts.get(event?.sessionID) ?? lastUserText(event?.messages)
        const text = await buildContext(store, { ...options, prompt })
        if (text && Array.isArray(event.system)) event.system.push({ type: "text", text })
      } catch (error) {
        console.error(`[${PLUGIN_ID}] could not load memory:`, error)
      }
    })

    // User prompt admission: remember the prompt for recall; "remember that ..." / "zapamatuj si, že ..." is saved right away.
    await ctx.session.hook("prompt", async (event) => {
      if (!pluginEnabled(PLUGIN_ID)) return
      try {
        const text = event?.prompt?.text
        if (event?.sessionID && typeof text === "string") {
          prompts.set(event.sessionID, text)
          if (prompts.size > 64) prompts.delete(prompts.keys().next().value)
        }
        if (options.autoCapture === false) return
        const found = extractExplicit(text)
        if (found && !looksLikeSecret(found.content)) {
          await store.add({ ...found, scope: found.scope === "project" && !store.project ? undefined : found.scope, source: "explicit" })
        }
      } catch (error) {
        console.error(`[${PLUGIN_ID}] could not capture memory:`, error)
      }
    })

    return () => store.close()
  },
}
