// opencode-repo-index: instant navigation for huge multi-project repositories (OpenCode 2.x, one file).
//
// Built for a 168-project C#/.NET solution (WinForms + WCF) but language-agnostic:
//   - parses .sln / .slnx, .csproj / .fsproj / .vbproj, package.json, Cargo.toml and pyproject.toml
//   - builds a local SQLite index (FTS5 when available): projects, target framework, output type,
//     the ProjectReference graph (dependencies AND reverse dependents), files and symbols
//     (C# classes / interfaces / records / structs / enums, WCF [ServiceContract] / [OperationContract],
//     WinForms Form / UserControl, methods with an access modifier, TS/JS exports, Python defs/classes, file names)
//   - incremental: only files whose mtime/size changed are re-parsed
//
// Runs by itself, in the background (no tool names to remember):
//   - on the first prompt in a workspace it builds the index; later prompts refresh it incrementally,
//     and files the agent writes are re-indexed right after the write
//   - when the workspace is a large multi-project repo (>= OPENCODE_REPO_INDEX_THRESHOLD projects,
//     default 10) every model request gets a compact <monorepo-navigator> block: the rules for working
//     in a huge solution PLUS an automatic lookup for the user's latest prompt ("najdi bug ve
//     FileExplorer" -> matching projects, who depends on them, the top symbols with file:line)
//   - a tiny repository gets nothing (zero tokens)
// The tools stay available for on-demand use: repo_index_build, repo_find_project, repo_project_graph,
// repo_find_symbol.
//
// OpenCode 2 contract used here (verified against @opencode/cli 2.4.2):
//   export default { id, setup(ctx) }
//   ctx.tool.transform(editor => editor.add({ name, description, input: <JSON Schema>, execute, options }))
//   ctx.session.hook("prompt",  e => e.sessionID, e.prompt.text)        <- user prompt admission
//   ctx.session.hook("context", e => e.system.push({ type: "text", text }))   <- every model request
//   ctx.tool.hook("execute.after", e => e.tool, e.input, e.status)
//
// Config (environment variables or plugin options):
//   OPENCODE_REPO_INDEX_AUTO       on (default) | off    automatic build + <monorepo-navigator> injection
//   OPENCODE_REPO_INDEX_THRESHOLD  projects needed to count as a large repo (default 10)
//   OPENCODE_REPO_INDEX_DIR        where index databases live (default <cache>/opencode/repo-index)
//   OPENCODE_REPO_INDEX_MAX_FILES  safety cap on indexed files (default 300000)
//   OPENCODE_REPO_INDEX_WAIT_MS    how long the first request waits for the first build (default 4000)
//   OPENCODE_REPO_INDEX_REFRESH_MS min. gap between automatic incremental refreshes (default 15000)
//   Plugin manager: /pm can switch the plugin off live (soft toggle, see manager/README.md).
//
// Storage: bun:sqlite inside OpenCode, node:sqlite under Node 22.5+ for tests. Nothing is written into
// the repository itself. Install: copy this file into ~/.config/opencode/plugins/.

import os from "node:os"
import path from "node:path"
import { readdirSync, statSync, readFileSync, mkdirSync, existsSync } from "node:fs"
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

const PLUGIN_ID = "repo-index"
const SCHEMA_VERSION = "3"

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

const truthy = (v, d) => (v === undefined || v === null || v === "" ? d : !/^(?:0|off|false|no)$/i.test(String(v)))

export function settings(options = {}, env = process.env) {
  const num = (v, d, min = 0) => {
    const n = Number(v)
    return Number.isFinite(n) && n >= min ? n : d
  }
  return {
    auto: truthy(env.OPENCODE_REPO_INDEX_AUTO ?? options.auto, true),
    threshold: num(env.OPENCODE_REPO_INDEX_THRESHOLD ?? options.threshold, 10, 1),
    maxFiles: num(env.OPENCODE_REPO_INDEX_MAX_FILES ?? options.maxFiles, 300000, 100),
    waitMs: num(env.OPENCODE_REPO_INDEX_WAIT_MS ?? options.waitMs, 4000, 0),
    refreshMs: num(env.OPENCODE_REPO_INDEX_REFRESH_MS ?? options.refreshMs, 15000, 0),
    dir: env.OPENCODE_REPO_INDEX_DIR || options.dir || "",
  }
}

export function cacheDir(env = process.env) {
  if (env.XDG_CACHE_HOME) return path.join(env.XDG_CACHE_HOME, "opencode", "repo-index")
  if (process.platform === "win32" && env.LOCALAPPDATA) return path.join(env.LOCALAPPDATA, "opencode", "repo-index")
  return path.join(os.homedir(), ".cache", "opencode", "repo-index")
}

export function dbPathFor(root, dir = "", env = process.env) {
  const key = process.platform === "win32" ? root.toLowerCase() : root
  const hash = createHash("sha1").update(key).digest("hex").slice(0, 16)
  return path.join(dir ? path.resolve(dir) : cacheDir(env), `${path.basename(root).replace(/[^\w.-]+/g, "_") || "root"}-${hash}.sqlite`)
}

// ---------------------------------------------------------------------------
// SQLite (runtime built-in driver, no native addons), cached prepared statements
// ---------------------------------------------------------------------------

async function openSqlite(file) {
  let db
  if (typeof globalThis.Bun !== "undefined") {
    const { Database } = await import("bun:sqlite")
    db = new Database(file, { create: true })
  } else {
    const { DatabaseSync } = await import("node:sqlite")
    db = new DatabaseSync(file)
  }
  const cache = new Map()
  const st = (sql) => {
    let s = cache.get(sql)
    if (!s) cache.set(sql, (s = db.prepare(sql)))
    return s
  }
  return {
    exec: (sql) => db.exec(sql),
    all: (sql, ...p) => st(sql).all(...p),
    get: (sql, ...p) => st(sql).get(...p) ?? undefined,
    run: (sql, ...p) => st(sql).run(...p),
    close: () => db.close(),
  }
}

// ---------------------------------------------------------------------------
// Walking the tree
// ---------------------------------------------------------------------------

export const IGNORE_DIRS = new Set([
  ".git", ".hg", ".svn", ".vs", ".vscode", ".idea", ".opencode", "node_modules", "bin", "obj", "packages",
  "dist", "build", "out", "target", "coverage", "TestResults", "__pycache__", ".venv", "venv", ".tox",
  ".next", ".nuxt", ".turbo", ".cache", ".gradle", "artifacts", ".nuget", "wwwroot_dist",
])
const PROJECT_FILE = /\.(?:csproj|fsproj|vbproj)$/i
const SOLUTION_FILE = /\.(?:sln|slnx)$/i
const SOURCE_EXT = new Map([
  [".cs", "cs"], [".vb", "vb"], [".fs", "fs"], [".ts", "ts"], [".tsx", "ts"], [".mts", "ts"], [".cts", "ts"],
  [".js", "js"], [".jsx", "js"], [".mjs", "js"], [".cjs", "js"], [".py", "py"], [".xaml", "xaml"],
  [".config", "config"], [".sql", "sql"], [".go", "go"], [".rs", "rs"], [".java", "java"], [".kt", "kt"],
])
const MANIFESTS = new Map([["package.json", "node"], ["Cargo.toml", "rust"], ["pyproject.toml", "python"]])

export function projectKind(name) {
  if (PROJECT_FILE.test(name)) return "dotnet"
  return MANIFESTS.get(name)
}

const rel = (root, abs) => path.relative(root, abs).split(path.sep).join("/")
const yieldLoop = () => new Promise((r) => setImmediate(r))

/**
 * Walks root. Returns { files: Map<rel, {mtime,size,lang,project}>, projects: [{rel,kind}], solutions: [rel] }.
 * A file belongs to the deepest directory that holds a project file (.csproj beats package.json etc.).
 */
export async function walk(root, { maxFiles = 300000 } = {}) {
  const files = new Map()
  const projects = []
  const solutions = []
  let truncated = false
  let lastYield = Date.now()
  const stack = [{ dir: root, project: null }]
  while (stack.length) {
    const { dir, project: parentProject } = stack.pop()
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    let here = null
    let herePriority = 9
    for (const e of entries) {
      if (!e.isFile()) continue
      const kind = projectKind(e.name)
      if (!kind) continue
      const r = rel(root, path.join(dir, e.name))
      projects.push({ rel: r, kind })
      const pri = kind === "dotnet" ? 0 : kind === "rust" ? 1 : kind === "python" ? 2 : 3
      if (pri < herePriority) {
        here = r
        herePriority = pri
      }
    }
    const project = here || parentProject
    for (const e of entries) {
      const name = e.name
      const abs = path.join(dir, name)
      if (e.isDirectory()) {
        if (IGNORE_DIRS.has(name) || (name.startsWith(".") && name !== ".github")) continue
        stack.push({ dir: abs, project })
        continue
      }
      if (!e.isFile()) continue
      const r = rel(root, abs)
      if (SOLUTION_FILE.test(name)) solutions.push(r)
      const ext = path.extname(name).toLowerCase()
      const lang = SOURCE_EXT.get(ext) || (projectKind(name) ? "project" : SOLUTION_FILE.test(name) ? "solution" : undefined)
      if (!lang) continue
      if (files.size >= maxFiles) {
        truncated = true
        continue
      }
      let st
      try {
        st = statSync(abs)
      } catch {
        continue
      }
      files.set(r, { mtime: Math.floor(st.mtimeMs), size: st.size, lang, project })
    }
    if (Date.now() - lastYield > 40) {
      await yieldLoop()
      lastYield = Date.now()
    }
  }
  return { files, projects, solutions, truncated }
}

// ---------------------------------------------------------------------------
// Project / solution parsing
// ---------------------------------------------------------------------------

const xmlTag = (xml, tag) => {
  const m = new RegExp(`<${tag}>\\s*([^<]+?)\\s*</${tag}>`, "i").exec(xml)
  return m ? m[1].trim() : undefined
}
const normRef = (p) => String(p).replace(/\\/g, "/").replace(/\$\([^)]*\)/g, "").trim()

/** Parses one project manifest. Returns { name, framework, output, refs: [abs-ish rel path or package name], refType }. */
export function parseProject(relPath, text, kind) {
  const dir = path.posix.dirname(relPath)
  const base = path.posix.basename(relPath)
  if (kind === "dotnet") {
    const name = xmlTag(text, "AssemblyName") || base.replace(/\.(?:cs|fs|vb)proj$/i, "")
    const framework = xmlTag(text, "TargetFrameworks") || xmlTag(text, "TargetFramework") || xmlTag(text, "TargetFrameworkVersion")
    const output = xmlTag(text, "OutputType") || (/Sdk="Microsoft\.NET\.Sdk\.Web"/i.test(text) ? "Web" : "Library")
    const refs = []
    for (const m of text.matchAll(/<ProjectReference\s+Include\s*=\s*"([^"]+)"/gi)) refs.push(path.posix.normalize(path.posix.join(dir, normRef(m[1]))))
    const sdk = /<Project\s+Sdk=/i.test(text)
    const winforms = /<UseWindowsForms>\s*true\s*</i.test(text) || /System\.Windows\.Forms/i.test(text)
    const wcf = /System\.ServiceModel/i.test(text)
    const tags = [sdk ? "sdk" : "legacy", winforms ? "winforms" : "", wcf ? "wcf" : "", /test/i.test(name) || /Microsoft\.NET\.Test\.Sdk|xunit|nunit|MSTest/i.test(text) ? "test" : ""].filter(Boolean)
    return { name, framework, output, refs, refType: "path", tags }
  }
  if (kind === "node") {
    let j = {}
    try {
      j = JSON.parse(text)
    } catch {}
    const deps = Object.keys({ ...(j.dependencies || {}), ...(j.devDependencies || {}), ...(j.peerDependencies || {}) })
    const output = j.bin ? "bin" : j.private ? "app" : "package"
    const framework = j.engines?.node ? `node ${j.engines.node}` : undefined
    return { name: typeof j.name === "string" && j.name ? j.name : path.posix.basename(dir === "." ? "root" : dir), framework, output, refs: deps, refType: "name", tags: /test/i.test(j.name || "") ? ["test"] : [] }
  }
  if (kind === "rust") {
    const pkg = /\[package\][^[]*?\bname\s*=\s*"([^"]+)"/s.exec(text)
    const refs = []
    for (const m of text.matchAll(/\bpath\s*=\s*"([^"]+)"/g)) refs.push(path.posix.normalize(path.posix.join(dir, normRef(m[1]), "Cargo.toml")))
    const edition = /\bedition\s*=\s*"([^"]+)"/.exec(text)
    return { name: pkg ? pkg[1] : path.posix.basename(dir), framework: edition ? `rust ${edition[1]}` : undefined, output: /\[\[bin\]\]|src\/main\.rs/.test(text) ? "bin" : "lib", refs, refType: "path", tags: [] }
  }
  if (kind === "python") {
    const m = /\[(?:project|tool\.poetry)\][^[]*?\bname\s*=\s*"([^"]+)"/s.exec(text)
    const req = /requires-python\s*=\s*"([^"]+)"/.exec(text)
    return { name: m ? m[1] : path.posix.basename(dir), framework: req ? `python ${req[1]}` : undefined, output: "package", refs: [], refType: "path", tags: [] }
  }
  return { name: base, refs: [], refType: "path", tags: [] }
}

/** Project paths listed in a .sln / .slnx (relative to the repo root). */
export function parseSolution(relPath, text) {
  const dir = path.posix.dirname(relPath)
  const out = []
  if (/\.slnx$/i.test(relPath)) {
    for (const m of text.matchAll(/<Project\s+[^>]*Path\s*=\s*"([^"]+)"/gi)) out.push(path.posix.normalize(path.posix.join(dir, normRef(m[1]))))
  } else {
    for (const m of text.matchAll(/^Project\("\{[^}]+\}"\)\s*=\s*"[^"]*"\s*,\s*"([^"]+)"/gm)) {
      const p = normRef(m[1])
      if (PROJECT_FILE.test(p)) out.push(path.posix.normalize(path.posix.join(dir, p)))
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// Symbol extraction (fast regex, no compiler)
// ---------------------------------------------------------------------------

/** "FileExplorerForm" -> "file explorer form fileexplorerform"; "order_validator" -> "order validator ..." */
export function tokenize(name) {
  const s = String(name)
  const parts = s
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((p) => p.toLowerCase())
  return [...new Set([...parts, s.toLowerCase().replace(/[^a-z0-9]+/g, "")])].join(" ")
}

const CS_SKIP_FILE = /(?:\.Designer\.cs|\.g\.cs|\.g\.i\.cs|AssemblyInfo\.cs|GlobalUsings\.g\.cs)$/i
const CS_TYPE = /^[ \t]*((?:\[[^\n]*?\][ \t]*(?:\r?\n[ \t]*)?)*)((?:(?:public|internal|private|protected|static|abstract|sealed|partial|readonly|unsafe|new|ref|file)\s+)*)(class|interface|struct|enum|record(?:\s+class|\s+struct)?)\s+@?([A-Za-z_]\w*)(?:\s*<[^>{\n]*>)?(?:\s*\([^)]*\))?(?:\s*:\s*([^{\n]+))?/gm
const CS_METHOD = /^[ \t]*((?:(?:public|internal|protected|private|static|virtual|override|abstract|async|sealed|extern|new|unsafe|partial)\s+)*(?:public|internal|protected|private)\s+(?:(?:static|virtual|override|abstract|async|sealed|extern|new|unsafe|partial)\s+)*)([\w<>\[\],.?]+(?:\s*<[^>\n]*>)?)\s+([A-Za-z_]\w*)\s*(?:<[^>\n]*>)?\s*\(/gm
const CS_OPERATION = /\[\s*(?:System\.ServiceModel\.)?OperationContract\b[^\]]*\]\s*(?:\[[^\]]*\]\s*)*([\w<>\[\],.?]+(?:\s*<[^>\n]*>)?)\s+([A-Za-z_]\w*)\s*\(/g
const NOT_NAMES = new Set(["if", "for", "foreach", "while", "switch", "catch", "using", "return", "new", "lock", "fixed", "when", "nameof", "typeof", "sizeof", "default", "await", "throw", "get", "set", "operator", "implicit", "explicit"])

function lineAt(text, index, state) {
  // incremental newline counter: indexes must be non-decreasing per state
  for (let i = state.i; i < index; i++) if (text.charCodeAt(i) === 10) state.line++
  state.i = Math.max(state.i, index)
  return state.line
}

/** Extracts symbols from one file. Returns [{ name, kind, container, line }]. */
export function extractSymbols(relPath, text, lang) {
  const out = []
  if (lang === "cs") {
    if (CS_SKIP_FILE.test(relPath)) return out
    const ns = /^\s*namespace\s+([\w.]+)/m.exec(text)?.[1] || ""
    const found = []
    for (const m of text.matchAll(CS_TYPE)) {
      const attrs = m[1] || ""
      const word = m[3].replace(/\s+/g, " ")
      const bases = (m[5] || "").trim()
      let kind = word.startsWith("record") ? "record" : word
      if (kind === "interface" && /\bServiceContract\b/.test(attrs)) kind = "wcf-contract"
      else if (kind === "class" && /\bServiceBehavior\b/.test(attrs)) kind = "wcf-service"
      else if (kind === "class" && /\bDataContract\b/.test(attrs)) kind = "data-contract"
      else if (kind === "class" && /(?:^|[\s,.])Form\b/.test(bases) && !/\bForms?\.Form\w/.test(bases)) kind = "form"
      else if (kind === "class" && /(?:^|[\s,.])UserControl\b/.test(bases)) kind = "usercontrol"
      found.push({ index: m.index + (m[1] || "").length, name: m[4], kind, container: ns })
    }
    const types = found.slice().sort((a, b) => a.index - b.index)
    const containerAt = (index) => {
      let c = ns
      for (const t of types) {
        if (t.index > index) break
        c = ns ? `${ns}.${t.name}` : t.name
      }
      return c
    }
    for (const m of text.matchAll(CS_OPERATION)) {
      if (NOT_NAMES.has(m[2])) continue
      found.push({ index: m.index, name: m[2], kind: "wcf-operation", container: containerAt(m.index) })
    }
    const ops = new Set(found.filter((f) => f.kind === "wcf-operation").map((f) => f.name))
    let methods = 0
    for (const m of text.matchAll(CS_METHOD)) {
      const name = m[3]
      if (NOT_NAMES.has(name) || NOT_NAMES.has(m[2]) || ops.has(name) || /^(?:class|interface|struct|enum|record|delegate|event)$/.test(m[2])) continue
      if (++methods > 400) break // pathological generated files
      found.push({ index: m.index, name, kind: "method", container: containerAt(m.index) })
    }
    found.sort((a, b) => a.index - b.index)
    const state = { i: 0, line: 1 }
    for (const f of found) out.push({ name: f.name, kind: f.kind, container: f.container, line: lineAt(text, f.index, state) })
    return out
  }
  if (lang === "ts" || lang === "js") {
    const state = { i: 0, line: 1 }
    for (const m of text.matchAll(/^[ \t]*export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function\*?|class|const|let|var|interface|type|enum|namespace)\s+([A-Za-z_$][\w$]*)/gm))
      out.push({ name: m[2], kind: m[1].replace("*", "") === "function" ? "function" : m[1] === "let" || m[1] === "var" ? "const" : m[1], container: "", line: lineAt(text, m.index, state) })
    return out
  }
  if (lang === "py") {
    const state = { i: 0, line: 1 }
    for (const m of text.matchAll(/^(?:async\s+)?(def|class)\s+([A-Za-z_]\w*)/gm))
      if (!m[2].startsWith("_")) out.push({ name: m[2], kind: m[1] === "def" ? "function" : "class", container: "", line: lineAt(text, m.index, state) })
    return out
  }
  return out
}

// ---------------------------------------------------------------------------
// The index
// ---------------------------------------------------------------------------

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS projects (key TEXT PRIMARY KEY, name TEXT, dir TEXT, kind TEXT, framework TEXT, output TEXT, tags TEXT, solutions TEXT);
CREATE TABLE IF NOT EXISTS edges (src TEXT, dst TEXT, PRIMARY KEY (src, dst));
CREATE TABLE IF NOT EXISTS missing (src TEXT, ref TEXT);
CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, project TEXT, mtime INTEGER, size INTEGER, lang TEXT);
CREATE TABLE IF NOT EXISTS symbols (id INTEGER PRIMARY KEY, path TEXT, project TEXT, name TEXT, kind TEXT, container TEXT, line INTEGER, tokens TEXT);
CREATE INDEX IF NOT EXISTS symbols_path ON symbols(path);
CREATE INDEX IF NOT EXISTS symbols_name ON symbols(name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS edges_dst ON edges(dst);
`

const READ_LIMIT = 768 * 1024

export function createIndex({ root, dbFile, maxFiles = 300000 } = {}) {
  root = path.resolve(root)
  let conn
  let fts = false
  let opening
  let building
  let builtAt = 0
  let lastStats
  let projectsDirty = true
  const dirty = new Set()

  async function open() {
    if (conn) return conn
    if (!opening)
      opening = (async () => {
        mkdirSync(path.dirname(dbFile), { recursive: true })
        const c = await openSqlite(dbFile)
        c.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY;")
        const v = (() => {
          try {
            return c.get("SELECT value FROM meta WHERE key = 'schema'")?.value
          } catch {
            return undefined
          }
        })()
        if (v !== SCHEMA_VERSION) c.exec("DROP TABLE IF EXISTS meta; DROP TABLE IF EXISTS projects; DROP TABLE IF EXISTS edges; DROP TABLE IF EXISTS missing; DROP TABLE IF EXISTS files; DROP TABLE IF EXISTS symbols; DROP TABLE IF EXISTS symbols_fts; DROP TABLE IF EXISTS projects_fts;")
        c.exec(SCHEMA)
        try {
          c.exec("CREATE VIRTUAL TABLE IF NOT EXISTS symbols_fts USING fts5(name, tokens, path, tokenize = 'unicode61 remove_diacritics 2')")
          c.exec("CREATE VIRTUAL TABLE IF NOT EXISTS projects_fts USING fts5(key UNINDEXED, name, tokens, path, tokenize = 'unicode61 remove_diacritics 2')")
          fts = true
        } catch {
          fts = false // SQLite without FTS5: LIKE search
        }
        c.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema', ?)", SCHEMA_VERSION)
        c.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('root', ?)", root)
        conn = c
        return c
      })()
    return opening
  }

  const tx = (c, fn) => {
    c.exec("BEGIN")
    try {
      const r = fn()
      c.exec("COMMIT")
      return r
    } catch (e) {
      try {
        c.exec("ROLLBACK")
      } catch {}
      throw e
    }
  }

  function readText(abs, size) {
    if (size > READ_LIMIT) return undefined
    try {
      return readFileSync(abs, "utf8")
    } catch {
      return undefined
    }
  }

  function removeFile(c, p) {
    if (fts) for (const r of c.all("SELECT id FROM symbols WHERE path = ?", p)) c.run("DELETE FROM symbols_fts WHERE rowid = ?", r.id)
    c.run("DELETE FROM symbols WHERE path = ?", p)
    c.run("DELETE FROM files WHERE path = ?", p)
  }

  function indexFile(c, p, info) {
    if (fts) for (const r of c.all("SELECT id FROM symbols WHERE path = ?", p)) c.run("DELETE FROM symbols_fts WHERE rowid = ?", r.id)
    c.run("DELETE FROM symbols WHERE path = ?", p)
    c.run("INSERT OR REPLACE INTO files (path, project, mtime, size, lang) VALUES (?, ?, ?, ?, ?)", p, info.project, info.mtime, info.size, info.lang)
    const base = path.posix.basename(p)
    const syms = [{ name: base, kind: "file", container: path.posix.dirname(p), line: 1 }]
    if (info.lang === "cs" || info.lang === "ts" || info.lang === "js" || info.lang === "py") {
      const text = readText(path.join(root, p), info.size)
      if (text) syms.push(...extractSymbols(p, text, info.lang))
    }
    let n = 0
    for (const s of syms) {
      const tokens = s.kind === "file" ? tokenize(base.replace(/\.[^.]+$/, "")) + " " + base.toLowerCase() : tokenize(s.name)
      const r = c.run("INSERT INTO symbols (path, project, name, kind, container, line, tokens) VALUES (?, ?, ?, ?, ?, ?, ?)", p, info.project, s.name, s.kind, s.container || "", s.line, tokens)
      if (fts) c.run("INSERT INTO symbols_fts (rowid, name, tokens, path) VALUES (?, ?, ?, ?)", Number(r.lastInsertRowid), s.name, tokens, p)
      n++
    }
    return n
  }

  function rebuildProjects(c, scan) {
    const parsed = []
    for (const p of scan.projects) {
      const info = scan.files.get(p.rel)
      const text = readText(path.join(root, p.rel), info?.size ?? 0) ?? ""
      parsed.push({ key: p.rel, kind: p.kind, dir: path.posix.dirname(p.rel), ...parseProject(p.rel, text, p.kind) })
    }
    const membership = new Map()
    for (const s of scan.solutions) {
      const text = readText(path.join(root, s), scan.files.get(s)?.size ?? 0) ?? ""
      for (const pr of parseSolution(s, text)) {
        const k = pr.toLowerCase()
        if (!membership.has(k)) membership.set(k, [])
        membership.get(k).push(s)
      }
    }
    const byPath = new Map(parsed.map((p) => [p.key.toLowerCase(), p.key]))
    const byName = new Map()
    for (const p of parsed) if (p.kind === "node") byName.set(p.name, p.key)
    tx(c, () => {
      c.exec("DELETE FROM projects; DELETE FROM edges; DELETE FROM missing;")
      if (fts) c.exec("DELETE FROM projects_fts")
      for (const p of parsed) {
        c.run(
          "INSERT OR REPLACE INTO projects (key, name, dir, kind, framework, output, tags, solutions) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          p.key, p.name, p.dir, p.kind, p.framework || "", p.output || "", (p.tags || []).join(","), (membership.get(p.key.toLowerCase()) || []).join(","),
        )
        if (fts) c.run("INSERT INTO projects_fts (key, name, tokens, path) VALUES (?, ?, ?, ?)", p.key, p.name, `${tokenize(p.name)} ${tokenize(path.posix.basename(p.dir))}`, p.key)
        for (const r of p.refs) {
          const dst = p.refType === "name" ? byName.get(r) : byPath.get(r.toLowerCase())
          if (dst && dst !== p.key) c.run("INSERT OR IGNORE INTO edges (src, dst) VALUES (?, ?)", p.key, dst)
          else if (!dst && p.refType === "path") c.run("INSERT INTO missing (src, ref) VALUES (?, ?)", p.key, r)
        }
      }
    })
    return parsed.length
  }

  async function doBuild({ force = false } = {}) {
    const t0 = performance.now()
    const c = await open()
    const scan = await walk(root, { maxFiles })
    const tWalk = performance.now()
    const known = new Map(c.all("SELECT path, project, mtime, size FROM files").map((r) => [r.path, r]))
    if (force) known.clear()
    let changed = 0
    let removed = 0
    let symbolsAdded = 0
    let projectFilesChanged = projectsDirty || force
    const todo = []
    for (const [p, info] of scan.files) {
      const k = known.get(p)
      if (!k || k.mtime !== info.mtime || k.size !== info.size || dirty.has(p)) todo.push([p, info])
      else if (k.project !== info.project) c.run("UPDATE files SET project = ? WHERE path = ?", info.project, p)
      if ((!k || k.mtime !== info.mtime || k.size !== info.size) && (info.lang === "project" || info.lang === "solution")) projectFilesChanged = true
    }
    const gone = force ? [] : [...known.keys()].filter((p) => !scan.files.has(p))
    if (force) {
      tx(c, () => {
        c.exec("DELETE FROM files; DELETE FROM symbols;")
        if (fts) c.exec("DELETE FROM symbols_fts")
      })
    }
    for (let i = 0; i < todo.length; i += 400) {
      tx(c, () => {
        for (const [p, info] of todo.slice(i, i + 400)) {
          symbolsAdded += indexFile(c, p, info)
          changed++
        }
      })
      await yieldLoop()
    }
    if (gone.length)
      tx(c, () => {
        for (const p of gone) {
          removeFile(c, p)
          removed++
          if (/\.(?:csproj|fsproj|vbproj|sln|slnx)$|(?:^|\/)(?:package\.json|Cargo\.toml|pyproject\.toml)$/i.test(p)) projectFilesChanged = true
        }
      })
    if (projectFilesChanged) rebuildProjects(c, scan)
    projectsDirty = false
    dirty.clear()
    builtAt = Date.now()
    const counts = {
      projects: c.get("SELECT COUNT(*) AS n FROM projects").n,
      solutions: scan.solutions.length,
      files: c.get("SELECT COUNT(*) AS n FROM files").n,
      symbols: c.get("SELECT COUNT(*) AS n FROM symbols WHERE kind != 'file'").n,
      edges: c.get("SELECT COUNT(*) AS n FROM edges").n,
    }
    c.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('built_at', ?)", new Date(builtAt).toISOString())
    lastStats = { ...counts, changed, removed, symbolsAdded, truncated: scan.truncated, walkMs: Math.round(tWalk - t0), elapsedMs: Math.round(performance.now() - t0), fts, dbFile }
    return lastStats
  }

  /** Builds or refreshes (incremental). Concurrent callers share one run. */
  function build(opts = {}) {
    if (building) return opts.force ? building.then(() => build(opts)) : building
    building = doBuild(opts).finally(() => {
      building = undefined
    })
    return building
  }

  async function ensure() {
    if (!builtAt) await build()
    else if (building) await building
    return open()
  }

  /** Re-index single files right after the agent writes them. */
  async function touch(paths) {
    const c = await open()
    if (!builtAt) return
    const list = []
    for (const abs of paths) {
      const p = rel(root, path.resolve(root, abs))
      if (p.startsWith("..")) continue
      if (/\.(?:csproj|fsproj|vbproj|sln|slnx)$|(?:^|\/)(?:package\.json|Cargo\.toml|pyproject\.toml)$/i.test(p)) {
        projectsDirty = true
        dirty.add(p)
        continue
      }
      const ext = path.extname(p).toLowerCase()
      const lang = SOURCE_EXT.get(ext)
      if (!lang) continue
      let st
      try {
        st = statSync(path.join(root, p))
      } catch {
        tx(c, () => removeFile(c, p))
        continue
      }
      const project = projectFor(c, p)
      list.push([p, { mtime: Math.floor(st.mtimeMs), size: st.size, lang, project }])
    }
    if (list.length) tx(c, () => list.forEach(([p, info]) => indexFile(c, p, info)))
    return list.length
  }

  function projectFor(c, p) {
    let best = null
    let bestLen = -1
    for (const r of c.all("SELECT key, dir, kind FROM projects")) {
      const d = r.dir === "." ? "" : r.dir + "/"
      if ((d === "" || p.startsWith(d)) && (d.length > bestLen || (d.length === bestLen && r.kind === "dotnet"))) {
        best = r.key
        bestLen = d.length
      }
    }
    return best
  }

  // ---- queries -------------------------------------------------------------

  const ftsQuery = (terms) => terms.map((t) => `"${t.replace(/"/g, "")}"*`).join(" OR ")

  async function findProjects(query, limit = 10) {
    const c = await ensure()
    const q = String(query || "").trim()
    if (!q) return c.all("SELECT * FROM projects ORDER BY name LIMIT ?", limit)
    const exact = c.all("SELECT * FROM projects WHERE name = ? COLLATE NOCASE OR key = ? COLLATE NOCASE LIMIT ?", q, q, limit)
    const terms = searchTerms(q)
    let rows = []
    if (terms.length && fts) rows = c.all(`SELECT p.* FROM projects_fts f JOIN projects p ON p.key = f.key WHERE projects_fts MATCH ? ORDER BY bm25(projects_fts) LIMIT ?`, ftsQuery(terms), limit * 2)
    else if (terms.length) rows = c.all(`SELECT * FROM projects WHERE ${terms.map(() => "(name LIKE ? OR key LIKE ?)").join(" OR ")} LIMIT ?`, ...terms.flatMap((t) => [`%${t}%`, `%${t}%`]), limit * 2)
    const seen = new Set()
    return [...exact, ...rows].filter((r) => !seen.has(r.key) && seen.add(r.key)).slice(0, limit)
  }

  async function findSymbols(query, { kind, project, limit = 20 } = {}) {
    const c = await ensure()
    const q = String(query || "").trim()
    if (!q) return []
    const filters = []
    const params = []
    if (kind) {
      filters.push("s.kind = ?")
      params.push(kind)
    }
    if (project) {
      const pr = (await resolveProject(project))?.key
      if (pr) {
        filters.push("s.project = ?")
        params.push(pr)
      }
    }
    const extra = filters.length ? ` AND ${filters.join(" AND ")}` : ""
    const exact = c.all(`SELECT s.* FROM symbols s WHERE s.name = ? COLLATE NOCASE${extra} ORDER BY CASE s.kind WHEN 'file' THEN 1 ELSE 0 END LIMIT ?`, q, ...params, limit)
    const terms = searchTerms(q)
    let rows = []
    if (terms.length && fts)
      rows = c.all(`SELECT s.* FROM symbols_fts f JOIN symbols s ON s.id = f.rowid WHERE symbols_fts MATCH ?${extra} ORDER BY bm25(symbols_fts, 4.0, 2.0, 0.5), CASE s.kind WHEN 'method' THEN 1 WHEN 'file' THEN 2 ELSE 0 END LIMIT ?`, ftsQuery(terms), ...params, limit * 3)
    else if (terms.length)
      rows = c.all(`SELECT s.* FROM symbols s WHERE (${terms.map(() => "s.tokens LIKE ?").join(" OR ")})${extra} LIMIT ?`, ...terms.map((t) => `%${t}%`), ...params, limit * 3)
    const seen = new Set()
    return [...exact, ...rows].filter((r) => !seen.has(r.id) && seen.add(r.id)).slice(0, limit)
  }

  async function resolveProject(nameOrPath) {
    const c = await ensure()
    const q = String(nameOrPath || "").trim().replace(/\\/g, "/")
    if (!q) return undefined
    return (
      c.get("SELECT * FROM projects WHERE key = ? COLLATE NOCASE OR name = ? COLLATE NOCASE OR dir = ? COLLATE NOCASE", q, q, q.replace(/\/$/, "")) ||
      (await findProjects(q, 1))[0]
    )
  }

  async function graph(nameOrPath) {
    const c = await ensure()
    const p = await resolveProject(nameOrPath)
    if (!p) return undefined
    const out = new Map()
    const inc = new Map()
    for (const e of c.all("SELECT src, dst FROM edges")) {
      if (!out.has(e.src)) out.set(e.src, [])
      out.get(e.src).push(e.dst)
      if (!inc.has(e.dst)) inc.set(e.dst, [])
      inc.get(e.dst).push(e.src)
    }
    const closure = (start, adj) => {
      const seen = new Set()
      const q = [...(adj.get(start) || [])]
      while (q.length) {
        const k = q.shift()
        if (seen.has(k) || k === start) continue
        seen.add(k)
        q.push(...(adj.get(k) || []))
      }
      return [...seen]
    }
    const info = new Map(c.all("SELECT key, name, tags, output FROM projects").map((r) => [r.key, r]))
    const named = (keys) => keys.map((k) => ({ key: k, name: info.get(k)?.name || k, test: (info.get(k)?.tags || "").includes("test"), output: info.get(k)?.output || "" })).sort((a, b) => a.name.localeCompare(b.name))
    return {
      project: p,
      dependencies: named(out.get(p.key) || []),
      allDependencies: named(closure(p.key, out)),
      dependents: named(inc.get(p.key) || []),
      allDependents: named(closure(p.key, inc)),
      missing: c.all("SELECT ref FROM missing WHERE src = ?", p.key).map((r) => r.ref),
      files: c.get("SELECT COUNT(*) AS n FROM files WHERE project = ?", p.key).n,
    }
  }

  async function overview() {
    const c = await open()
    return {
      projects: c.get("SELECT COUNT(*) AS n FROM projects").n,
      solutions: c.all("SELECT DISTINCT solutions FROM projects WHERE solutions != ''").flatMap((r) => r.solutions.split(",")).filter((v, i, a) => a.indexOf(v) === i).length,
      files: c.get("SELECT COUNT(*) AS n FROM files").n,
      symbols: c.get("SELECT COUNT(*) AS n FROM symbols WHERE kind != 'file'").n,
      kinds: c.all("SELECT kind, COUNT(*) AS n FROM projects GROUP BY kind").reduce((a, r) => ({ ...a, [r.kind]: r.n }), {}),
    }
  }

  return {
    root,
    dbFile,
    build,
    ensure,
    touch,
    findProjects,
    findSymbols,
    resolveProject,
    graph,
    overview,
    get builtAt() {
      return builtAt
    },
    get building() {
      return Boolean(building)
    },
    get stats() {
      return lastStats
    },
    get fts() {
      return fts
    },
    close() {
      try {
        conn?.close()
      } catch {}
      conn = undefined
      opening = undefined
    },
  }
}

// ---------------------------------------------------------------------------
// Prompt -> search terms
// ---------------------------------------------------------------------------

const STOP = new Set(
  ("the and for with that this from into have has was were are you your our can could would should will please just also then than what when where which how why who not but all any some its let make " +
    "fix find look check bug bugs issue issues error errors problem code file files function method class repo project projects solution app application part parts help need want use using add new change update " +
    "there here about after before does doesn did done get got like work works working broken wrong right left show see " +
    "je jsem jsi jsme jste jsou byl byla bylo by bych aby ale ani nebo pro pri při ktery který ktera která které co jak kde kdy proc proč tak take také jen uz už ted teď prosim prosím " +
    "najdi oprav udelej udělej pridej přidej zmen změň chci muzes můžeš potrebuju potřebuju mrkni podivej podívej tento tato toto tady tam neco něco nejak nějak cast část casti části aplikace aplikaci " +
    "chyba chybu chyby bug bugu problem problém funkce soubor soubory trida třída tridu třídu metoda metodu kod kód tomhle teto této tuhle tenhle " +
    "nejde nefunguje funguje kdyz když spadne pada padá hazi hází proste prostě porad pořád nekdy někdy obcas občas zase vubec vůbec mel měl mela měla").split(/\s+/),
)

/** Distinctive search terms: identifiers kept whole and split, plain words stemmed for prefix search. */
export function searchTerms(text, max = 8) {
  const raw = String(text ?? "").replace(/```[\s\S]*?```/g, " ").slice(0, 4000)
  const out = []
  const add = (t) => {
    t = t.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "")
    if (t.length < 3 || STOP.has(t) || /^\d+$/.test(t) || out.includes(t)) return
    out.push(t)
  }
  // identifiers first: CamelCase, dotted, snake_case, things in backticks
  const ids = raw.match(/`([^`]{2,80})`|\b[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+\b|\b[A-Z][a-z0-9]+(?:[A-Z][A-Za-z0-9]*)+\b|\b[a-z]+[A-Z][A-Za-z0-9]*\b|\b[a-z0-9]+_[a-z0-9_]+\b|\bI[A-Z][a-z]\w+\b/g) || []
  for (let id of ids) {
    id = id.replace(/`/g, "")
    for (const part of id.split(/[.\s/\\]+/)) {
      if (!part) continue
      add(part.replace(/[^\w]/g, ""))
      if (out.length >= max) return out
    }
  }
  for (const w of raw.split(/[^\p{L}\p{N}_]+/u)) {
    if (!w || /[A-Z].*[A-Z]/.test(w)) continue
    let t = w.toLowerCase()
    if (STOP.has(t)) continue
    if (t.length > 7) t = t.slice(0, Math.max(5, t.length - 3)) // validation -> validat, explorer -> explo
    add(t)
    if (out.length >= max) break
  }
  return out.slice(0, max)
}

// ---------------------------------------------------------------------------
// <monorepo-navigator> context
// ---------------------------------------------------------------------------

export function navigatorRules(ov) {
  const dotnet = (ov.kinds?.dotnet || 0) > 0
  return [
    `<monorepo-navigator projects="${ov.projects}" files="${ov.files}" symbols="${ov.symbols}"${ov.solutions ? ` solutions="${ov.solutions}"` : ""}>`,
    `This workspace is a large multi-project repository (${ov.projects} projects). Work scoped, not repo-wide:`,
    "- Locate before reading: repo_find_symbol (types, WCF contracts, forms, methods, file names), repo_find_project, repo_project_graph (dependencies, reverse dependents, build scope). Do not grep or list the whole repo blindly.",
    dotnet
      ? "- Never build or test the whole solution. Build only touched projects: dotnet build <path>.csproj (add --no-dependencies when its references are already built); test only affected test projects from repo_project_graph."
      : "- Never build or test everything. Build and test only the affected packages and their dependents from repo_project_graph.",
    "- Read a few files at a time using exact paths from the index; a change to a shared project can break its reverse dependents, so check them.",
    "- Full playbook: the monorepo-navigator skill.",
  ].join("\n")
}

const shortPath = (p, max = 90) => (p.length > max ? "…" + p.slice(-(max - 1)) : p)

/** The automatic lookup for one prompt, capped at ~maxChars. */
export async function navigatorLookup(index, prompt, { maxChars = 1200 } = {}) {
  const terms = searchTerms(prompt, 6)
  if (!terms.length) return ""
  const [projects, found] = await Promise.all([index.findProjects(terms.join(" "), 3), index.findSymbols(terms.join(" "), { limit: 40 })])
  // rank by how many prompt terms a symbol covers (name tokens + path), so "FileExplorer ... refresh"
  // prefers FileExplorerForm.RefreshView over RefreshView in 40 other forms
  const hay = (s) => `${s.tokens || ""} ${String(s.path).toLowerCase().replace(/[^a-z0-9]+/g, " ")} ${String(s.path).toLowerCase().replace(/[^a-z0-9]+/g, "")}`
  const scored = found.map((s, i) => ({ s, i, score: terms.filter((t) => hay(s).includes(t)).length }))
  const best = Math.max(0, ...scored.map((x) => x.score))
  const symbols = scored
    .filter((x) => x.score === best || (best > 1 && x.score >= best - 1 && x.s.kind !== "method"))
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map((x) => x.s)
  if (!projects.length && !symbols.length) return ""
  const lines = [`Auto-lookup for the latest request (terms: ${terms.join(", ")}):`]
  const freq = new Map()
  for (const s of symbols) if (s.project) freq.set(s.project, (freq.get(s.project) || 0) + 1)
  const bySymbols = [...freq.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k)
  const projectKeys = [...new Set([...projects.map((p) => p.key), ...bySymbols])].slice(0, 3)
  if (projectKeys.length) lines.push("Projects:")
  for (const key of projectKeys) {
    const g = await index.graph(key)
    if (!g) continue
    const p = g.project
    const meta = [p.output, p.framework].filter(Boolean).join(" ")
    const users = g.allDependents.length ? ` <- used by ${g.allDependents.length}${g.dependents.length ? `: ${g.dependents.slice(0, 4).map((d) => d.name).join(", ")}${g.dependents.length > 4 ? ", …" : ""}` : ""}` : " <- nothing depends on it"
    lines.push(`- ${p.name} (${shortPath(p.key)}${meta ? `, ${meta}` : ""}; ${g.dependencies.length} deps)${users}`)
  }
  const syms = symbols.filter((s) => s.kind !== "file").slice(0, 6)
  const filesOnly = symbols.filter((s) => s.kind === "file").slice(0, 3)
  if (syms.length) lines.push("Symbols:")
  for (const s of syms) lines.push(`- ${s.kind} ${s.container && s.kind !== "file" ? `${s.container.split(".").slice(-1)[0]}.` : ""}${s.name} — ${shortPath(s.path)}:${s.line}`)
  if (filesOnly.length) lines.push(`Files: ${filesOnly.map((s) => shortPath(s.path, 70)).join(", ")}`)
  lines.push("Verify with repo_find_symbol / repo_project_graph before editing; this lookup is heuristic.")
  let text = lines.join("\n")
  if (text.length > maxChars) text = text.slice(0, maxChars - 2) + " …"
  return text
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const projLine = (p) => `- ${p.name}  [${p.kind}${p.output ? ` ${p.output}` : ""}${p.framework ? ` ${p.framework}` : ""}${p.tags ? ` ${p.tags}` : ""}]  ${p.key}`

export function defineTools(getIndex) {
  return [
    {
      name: "repo_index_build",
      description: "Build or refresh (incrementally) the local index of projects, the project dependency graph, files and symbols for this workspace. Usually automatic; call it after big changes (git pull, branch switch) or with force=true to rebuild from scratch.",
      input: { type: "object", properties: { force: { type: "boolean", description: "Re-parse everything (default false = only changed files)." } }, additionalProperties: false },
      async execute(input) {
        const s = await getIndex().build({ force: Boolean(input?.force) })
        return {
          content: `Index ${input?.force ? "rebuilt" : "refreshed"} in ${s.elapsedMs} ms (walk ${s.walkMs} ms): ${s.projects} projects, ${s.solutions} solutions, ${s.files} files, ${s.symbols} symbols, ${s.edges} project references. Re-parsed ${s.changed} file(s), removed ${s.removed}.${s.truncated ? " File cap reached; set OPENCODE_REPO_INDEX_MAX_FILES higher." : ""}${s.fts ? "" : " (FTS5 unavailable: using slower LIKE search.)"}`,
        }
      },
    },
    {
      name: "repo_find_project",
      description: "Find projects (csproj/fsproj/vbproj, package.json, Cargo.toml, pyproject.toml) by name or path words, fuzzy. Instant even with hundreds of projects. Empty query lists projects.",
      input: { type: "object", properties: { query: { type: "string", description: "Project name or words, e.g. \"FileExplorer\" or \"order service\"." }, limit: { type: "integer", minimum: 1, maximum: 100, description: "Max results (default 15)." } }, additionalProperties: false },
      async execute(input) {
        const rows = await getIndex().findProjects(input?.query, Math.min(100, Number(input?.limit) || 15))
        if (!rows.length) return { content: `No project matches "${input?.query}".` }
        return { content: rows.map(projLine).join("\n") }
      },
    },
    {
      name: "repo_project_graph",
      description: "Dependencies and reverse dependents (direct + transitive) of one project from its ProjectReference / workspace graph, plus the minimal build and test scope for changing it.",
      input: { type: "object", properties: { project: { type: "string", description: "Project name, project file path or folder." } }, required: ["project"], additionalProperties: false },
      async execute(input) {
        const g = await getIndex().graph(input?.project)
        if (!g) return { content: `No project matches "${input?.project}". Try repo_find_project.` }
        const p = g.project
        const names = (list, max = 40) => (list.length ? list.slice(0, max).map((d) => d.name + (d.test ? " (test)" : "")).join(", ") + (list.length > max ? `, … (+${list.length - max})` : "") : "none")
        const tests = g.allDependents.filter((d) => d.test)
        const isDotnet = p.kind === "dotnet"
        const lines = [
          `${p.name}  [${p.kind}${p.output ? ` ${p.output}` : ""}${p.framework ? ` ${p.framework}` : ""}${p.tags ? ` ${p.tags}` : ""}]`,
          `file: ${p.key}${p.solutions ? `\nsolutions: ${p.solutions}` : ""}\nsource files: ${g.files}`,
          "",
          `Depends on (direct ${g.dependencies.length}): ${names(g.dependencies)}`,
          `Depends on (transitive ${g.allDependencies.length}): ${names(g.allDependencies, 25)}`,
          `Used by (direct ${g.dependents.length}): ${names(g.dependents)}`,
          `Used by (transitive ${g.allDependents.length}): ${names(g.allDependents, 25)}`,
        ]
        if (g.missing.length) lines.push(`Unresolved references: ${g.missing.join(", ")}`)
        lines.push("", "Build scope:")
        if (isDotnet) {
          lines.push(`- just this project (references already built): dotnet build "${p.key}" --no-dependencies`)
          lines.push(`- this project + its ${g.allDependencies.length} dependencies: dotnet build "${p.key}"`)
          if (g.allDependents.length) lines.push(`- a change to its public API can break ${g.allDependents.length} dependent project(s): rebuild the direct ones first (${names(g.dependents, 8)})`)
          if (tests.length) lines.push(`- affected test projects: ${tests.map((t) => `dotnet test "${t.key}"`).slice(0, 8).join(" ; ")}`)
        } else {
          lines.push(`- build/test this package and its ${g.allDependents.length} dependent(s); nothing else needs rebuilding`)
        }
        return { content: lines.join("\n") }
      },
    },
    {
      name: "repo_find_symbol",
      description: "Instant full-text search of the symbol index instead of grepping the repo: C# classes, interfaces, records, structs, enums, WCF service contracts and operations, WinForms forms and user controls, methods (incl. private event handlers), TS/JS exports, Python defs, and file names. Returns file:line.",
      input: {
        type: "object",
        properties: {
          query: { type: "string", description: "Name or words, e.g. \"FileExplorerForm\", \"order validat\", \"IOrderService\"." },
          kind: { type: "string", enum: ["class", "interface", "struct", "enum", "record", "wcf-contract", "wcf-operation", "wcf-service", "data-contract", "form", "usercontrol", "method", "function", "const", "type", "file"], description: "Only this kind." },
          project: { type: "string", description: "Only inside this project (name or path)." },
          limit: { type: "integer", minimum: 1, maximum: 100, description: "Max results (default 20)." },
        },
        required: ["query"],
        additionalProperties: false,
      },
      async execute(input) {
        const rows = await getIndex().findSymbols(input?.query, { kind: input?.kind, project: input?.project, limit: Math.min(100, Number(input?.limit) || 20) })
        if (!rows.length) return { content: `No symbol matches "${input?.query}".` }
        return { content: rows.map((s) => `- ${s.kind} ${s.kind === "file" ? s.path : `${s.container ? s.container + "." : ""}${s.name} — ${s.path}:${s.line}`}${s.project ? `  [${path.posix.basename(s.project)}]` : ""}`).join("\n") }
      },
    },
  ]
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

const WRITE_TOOLS = new Set(["write", "edit", "patch", "apply_patch", "multiedit", "multi_edit"])
const inputPaths = (input) => {
  if (!input || typeof input !== "object") return []
  const out = []
  for (const k of ["path", "filePath", "file_path", "file"]) if (typeof input[k] === "string") out.push(input[k])
  if (typeof input.patch === "string" || typeof input.patchText === "string")
    for (const m of String(input.patch ?? input.patchText).matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) out.push(m[1].trim())
  return out
}

function workspaceRoot(location) {
  const dirs = [location?.project?.directory, location?.directory, process.cwd()]
  for (const d of dirs) {
    if (!d || typeof d !== "string") continue
    const r = path.resolve(d)
    if (path.parse(r).root === r || r === path.resolve(os.homedir())) continue
    return r
  }
  return undefined
}

const withTimeout = (p, ms) => Promise.race([p.then(() => true, () => true), new Promise((r) => setTimeout(() => r(false), ms).unref?.())])

export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    const o = settings(ctx?.options || {})
    const root = workspaceRoot(ctx?.location)
    let index
    const getIndex = () => {
      if (!index) {
        const r = root || process.cwd()
        index = createIndex({ root: r, dbFile: dbPathFor(r, o.dir), maxFiles: o.maxFiles })
      }
      return index
    }
    const TOOL_NAMES = defineTools(getIndex).map((t) => t.name)

    await ctx.tool.transform((editor) => {
      for (const tool of gateTools(PLUGIN_ID, defineTools(getIndex))) editor.add({ ...tool, options: { codemode: false } })
    })

    if (!o.auto || !root) return () => index?.close()

    const prompts = new Map() // sessionID -> latest prompt text
    const lookups = new Map() // sessionID -> { prompt, text }
    let rules = { builtAt: -1, text: "", large: false }
    let first

    const refresh = () => {
      const idx = getIndex()
      if (!idx.builtAt) return (first ??= idx.build().catch((e) => console.error(`[${PLUGIN_ID}] index build failed:`, e?.message ?? e)))
      if (!idx.building && Date.now() - idx.builtAt > o.refreshMs) return idx.build().catch(() => {})
      return Promise.resolve()
    }

    await ctx.session.hook("prompt", async (event) => {
      if (!pluginEnabled(PLUGIN_ID)) return
      try {
        if (event?.sessionID && typeof event?.prompt?.text === "string") {
          prompts.set(event.sessionID, event.prompt.text)
          lookups.delete(event.sessionID)
          if (prompts.size > 64) prompts.delete(prompts.keys().next().value)
        }
        refresh() // background; the context hook waits briefly for it
      } catch {}
    })

    await ctx.session.hook("context", async (event) => {
      if (!pluginEnabled(PLUGIN_ID)) return hideTools(event, TOOL_NAMES)
      try {
        const idx = getIndex()
        const pending = refresh()
        if (!idx.builtAt) await withTimeout(pending, o.waitMs)
        if (!idx.builtAt) return // still building in the background: next request
        if (rules.builtAt !== idx.builtAt) {
          const ov = await idx.overview()
          rules = { builtAt: idx.builtAt, large: ov.projects >= o.threshold, text: navigatorRules(ov) }
        }
        if (!rules.large || !Array.isArray(event?.system)) return // small repo: stay silent
        const sid = event.sessionID
        let prompt = prompts.get(sid)
        if (prompt === undefined) {
          prompt = lastUserText(event.messages)
          if (prompt) prompts.set(sid, prompt)
        }
        let cached = lookups.get(sid)
        if (!cached || cached.prompt !== prompt) {
          cached = { prompt, text: prompt ? await navigatorLookup(idx, prompt).catch(() => "") : "" }
          lookups.set(sid, cached)
          if (lookups.size > 64) lookups.delete(lookups.keys().next().value)
        }
        event.system.push({ type: "text", text: `${rules.text}${cached.text ? `\n${cached.text}` : ""}\n</monorepo-navigator>` })
      } catch (error) {
        console.error(`[${PLUGIN_ID}] navigator skipped:`, error?.message ?? error)
      }
    })

    await ctx.tool.hook("execute.after", async (event) => {
      try {
        if (!pluginEnabled(PLUGIN_ID) || !WRITE_TOOLS.has(event?.tool) || event?.status === "error") return
        const paths = inputPaths(event.input)
        if (paths.length && index?.builtAt) {
          await index.touch(paths)
          for (const k of lookups.keys()) lookups.delete(k)
        }
      } catch {}
    })

    return () => index?.close()
  },
}

/** Latest user text from a session request's messages. */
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
