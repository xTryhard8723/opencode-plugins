// opencode-auto-verify: instant syntax / build check right after the agent edits a file, for OpenCode 2.x.
//
// What it does (all local, deterministic, no LLM calls, no npm install, no build step):
//   After every successful write / edit / patch (ctx.tool.hook("execute.after")) it checks the edited file and,
//   only when something is wrong, appends a compact error report to that tool result, so the model sees the
//   mistake right away and fixes it before it says "done":
//     .json .jsonc .code-workspace     in-process JSON.parse (comments + trailing commas allowed for jsonc)  < 1 ms
//     .js .mjs .cjs .jsx .ts .tsx ...  in-process Bun.Transpiler syntax check (OpenCode runs on Bun);
//                                      outside Bun: `node --check` for plain JavaScript
//     .csproj .vbproj .fsproj .props .targets .xml .xaml .config .resx .nuspec .svg
//                                      in-process XML well-formedness check (tags, quotes, comments, CDATA)
//     .cs .vb .fs                      targeted `dotnet build <nearest .csproj> --no-restore --no-dependencies -v q -nologo`
//                                      (nearest project file, max 5 folders up; never a whole solution; timeout + cooldown)
//     .py                              python3 / python / py: ast.parse (no __pycache__ written)
//   Files that are binary, huge, outside the workspace, or whose checker is not installed are skipped quietly.
//   A missing dotnet/python never fails the tool call.
//   Tools for the agent: verify_file (check any file on demand), verify_status (recent checks, pass/fail counts).
//
// OpenCode 2 contract used here (verified against @opencode/cli 2.4.2):
//   export default { id, setup(ctx) }
//   ctx.tool.transform(editor => editor.add({ name, description, input, execute, options }))
//   ctx.tool.hook("execute.after", e => { e.tool, e.input, e.status, e.result })   <- e.result may be replaced
//   ctx.session.hook("context", e => { e.tools })                                    <- hide tools while disabled
//
// Config (environment variables, or plugin options with the same names in camelCase):
//   OPENCODE_AUTOVERIFY                   on (default) | off   automatic checks (verify_file always works)
//   OPENCODE_AUTOVERIFY_DOTNET            on (default) | off   targeted dotnet build after .cs/.vb/.fs edits
//   OPENCODE_AUTOVERIFY_DOTNET_TIMEOUT    seconds (default 30) a slower build is stopped and reported as skipped
//   OPENCODE_AUTOVERIFY_DOTNET_COOLDOWN   seconds (default 8)  the same project is not rebuilt more often than this
//   OPENCODE_AUTOVERIFY_TIMEOUT           seconds (default 10) for node/python checks
//   OPENCODE_AUTOVERIFY_MAX_LINES         error lines shown (default 15)
//   OPENCODE_AUTOVERIFY_MAX_KB            bigger files are skipped (default 2048)
//   OPENCODE_AUTOVERIFY_REPORT_OK         off (default) | on   also append a one-line "ok" note after passing checks
//
// Install: copy this one file into ~/.config/opencode/plugins/ (or <project>/.opencode/plugins/) and restart OpenCode.

import path from "node:path"
import { execFile } from "node:child_process"
import { readFile, stat, readdir } from "node:fs/promises"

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

const PLUGIN_ID = "auto-verify"
export const EDIT_TOOLS = new Set(["write", "edit", "multiedit", "multi_edit", "patch", "apply_patch", "slim_edit", "str_replace", "create"])
const TOOL_NAMES = ["verify_file", "verify_status"]

const JSON_EXT = new Set([".json", ".jsonc", ".code-workspace"])
const JSONC_EXT = new Set([".jsonc", ".code-workspace"])
const JSONC_NAMES = /^(?:tsconfig.*|jsconfig.*|\.eslintrc|opencode|settings|launch|tasks|extensions|devcontainer|cli)\.json$/i
const SCRIPT_LOADER = { ".js": "jsx", ".mjs": "jsx", ".cjs": "jsx", ".jsx": "jsx", ".ts": "ts", ".mts": "ts", ".cts": "ts", ".tsx": "tsx" }
const XML_EXT = new Set([".xml", ".csproj", ".vbproj", ".fsproj", ".props", ".targets", ".xaml", ".axaml", ".config", ".resx", ".nuspec", ".svg", ".manifest", ".runsettings", ".ruleset", ".wxs", ".plist"])
const DOTNET_EXT = { ".cs": ".csproj", ".vb": ".vbproj", ".fs": ".fsproj" }
const PY_EXT = new Set([".py", ".pyw"])

const flag = (v, d) => {
  if (v === undefined || v === null || v === "") return d
  return !/^(?:0|off|false|no|disabled?)$/i.test(String(v).trim())
}
const num = (v, d) => {
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? n : d
}

export function readConfig(options = {}, env = process.env) {
  return {
    auto: flag(env.OPENCODE_AUTOVERIFY ?? options.autoverify ?? options.auto, true),
    dotnet: flag(env.OPENCODE_AUTOVERIFY_DOTNET ?? options.autoverifyDotnet ?? options.dotnet, true),
    dotnetTimeoutMs: num(env.OPENCODE_AUTOVERIFY_DOTNET_TIMEOUT ?? options.autoverifyDotnetTimeout ?? options.dotnetTimeout, 30) * 1000,
    dotnetCooldownMs: num(env.OPENCODE_AUTOVERIFY_DOTNET_COOLDOWN ?? options.autoverifyDotnetCooldown ?? options.dotnetCooldown, 8) * 1000,
    timeoutMs: num(env.OPENCODE_AUTOVERIFY_TIMEOUT ?? options.autoverifyTimeout ?? options.timeout, 10) * 1000,
    maxLines: Math.max(1, num(env.OPENCODE_AUTOVERIFY_MAX_LINES ?? options.autoverifyMaxLines ?? options.maxLines, 15)),
    maxBytes: num(env.OPENCODE_AUTOVERIFY_MAX_KB ?? options.autoverifyMaxKb ?? options.maxKb, 2048) * 1024,
    reportOk: flag(env.OPENCODE_AUTOVERIFY_REPORT_OK ?? options.autoverifyReportOk ?? options.reportOk, false),
  }
}

// ---------------------------------------------------------------------------
// checkers (pure, in-process)
// ---------------------------------------------------------------------------

function lineCol(text, offset) {
  let line = 1
  let last = -1
  for (let i = 0; i < offset && i < text.length; i++) if (text.charCodeAt(i) === 10) (line++, (last = i))
  return { line, col: offset - last }
}

/** Removes // and /* *\/ comments and trailing commas outside strings, keeping offsets (comments become spaces). */
export function stripJsonComments(text) {
  let out = ""
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '"') {
      let j = i + 1
      while (j < text.length && text[j] !== '"' && text[j] !== "\n") j += text[j] === "\\" ? 2 : 1
      out += text.slice(i, j + 1)
      i = j
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") (out += " "), i++
      if (i < text.length) out += "\n"
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2)
      const stop = end < 0 ? text.length : end + 2
      out += text.slice(i, stop).replace(/[^\n]/g, " ")
      i = stop - 1
    } else out += c
  }
  return out.replace(/,(\s*[}\]])/g, " $1")
}

export function checkJson(text, { jsonc = false } = {}) {
  const src = (jsonc ? stripJsonComments(text) : text).replace(/^\uFEFF/, "")
  if (!src.trim()) return { ok: true, note: "empty file" }
  try {
    JSON.parse(src)
    return { ok: true }
  } catch (e) {
    const msg = String(e?.message ?? e)
    // V8: "... at position 12 (line 2 column 5)"; Bun/JSC: "JSON Parse error: ..." (no position)
    const pos = /position (\d+)/.exec(msg)
    const lc = /line (\d+) column (\d+)/.exec(msg)
    const where = lc ? { line: Number(lc[1]), col: Number(lc[2]) } : pos ? lineCol(src, Number(pos[1])) : locateJsonError(src)
    const text = where?.msg || msg.replace(/\s*\(line \d+ column \d+\)/, "").replace(/ in JSON at position \d+/, "")
    const line = where ? src.split(/\r?\n/)[where.line - 1] : undefined
    return { ok: false, errors: [`${where ? `line ${where.line}, col ${where.col}: ` : ""}${text}${line !== undefined ? `\n    ${line.trim().slice(0, 160)}` : ""}`] }
  }
}

/** Strict JSON scanner used only to locate an error when the engine's message has no position. Returns { at, msg }. */
export function locateJsonError(src) {
  let i = 0
  const ws = () => {
    while (i < src.length && " \t\r\n".includes(src[i])) i++
  }
  const fail = (msg) => {
    throw { at: i, msg }
  }
  const str = () => {
    i++
    while (i < src.length && src[i] !== '"') {
      if (src[i] === "\\") i++
      else if (src.charCodeAt(i) < 32) fail("control character in string")
      i++
    }
    if (i >= src.length) fail("unterminated string")
    i++
  }
  const value = () => {
    ws()
    const c = src[i]
    if (c === "{") {
      i++
      ws()
      if (src[i] === "}") return void i++
      for (;;) {
        ws()
        if (src[i] !== '"') fail(src[i] === "}" ? "trailing comma before }" : `expected a "quoted" property name, found ${JSON.stringify(src[i] ?? "end of file")}`)
        str()
        ws()
        if (src[i] !== ":") fail(`expected ":" after property name`)
        i++
        value()
        ws()
        if (src[i] === ",") {
          i++
          continue
        }
        if (src[i] === "}") return void i++
        fail(`expected "," or "}" after a property value`)
      }
    }
    if (c === "[") {
      i++
      ws()
      if (src[i] === "]") return void i++
      for (;;) {
        ws()
        if (src[i] === "]") fail("trailing comma before ]")
        value()
        ws()
        if (src[i] === ",") {
          i++
          continue
        }
        if (src[i] === "]") return void i++
        fail(`expected "," or "]" in array`)
      }
    }
    if (c === '"') return str()
    const lit = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(src.slice(i, i + 64))
    if (lit) return void (i += lit[0].length)
    fail(c === undefined ? "unexpected end of file" : `unexpected ${JSON.stringify(c)}`)
  }
  try {
    value()
    ws()
    if (i < src.length) fail("unexpected content after the JSON value")
    return undefined
  } catch (e) {
    if (e && typeof e.at === "number") return { ...lineCol(src, e.at), msg: e.msg }
    return undefined
  }
}

/** XML well-formedness: matching tags, quoted attributes, comments, CDATA, processing instructions, DOCTYPE. */
export function checkXml(text) {
  const src = text.replace(/^\uFEFF/, "")
  const stack = []
  const err = (offset, msg) => {
    const { line, col } = lineCol(src, offset)
    return { ok: false, errors: [`line ${line}, col ${col}: ${msg}`] }
  }
  let i = 0
  let root = 0
  while (i < src.length) {
    const lt = src.indexOf("<", i)
    if (lt < 0) break
    const between = src.slice(i, lt)
    if (!stack.length && root && between.trim()) return err(i, "text after the root element")
    const amp = /&(?!(?:[A-Za-z_][\w.-]*|#\d+|#x[0-9A-Fa-f]+);)/.exec(between)
    if (amp) return err(i + amp.index, `unescaped "&" (use &amp;)`)
    if (src.startsWith("<!--", lt)) {
      const end = src.indexOf("-->", lt + 4)
      if (end < 0) return err(lt, "unclosed comment <!--")
      i = end + 3
    } else if (src.startsWith("<![CDATA[", lt)) {
      const end = src.indexOf("]]>", lt + 9)
      if (end < 0) return err(lt, "unclosed <![CDATA[")
      i = end + 3
    } else if (src.startsWith("<?", lt)) {
      const end = src.indexOf("?>", lt + 2)
      if (end < 0) return err(lt, "unclosed <? processing instruction")
      i = end + 2
    } else if (src.startsWith("<!", lt)) {
      let depth = 0
      let j = lt + 2
      for (; j < src.length; j++) {
        if (src[j] === "[") depth++
        else if (src[j] === "]") depth--
        else if (src[j] === ">" && depth <= 0) break
      }
      if (j >= src.length) return err(lt, "unclosed <!DOCTYPE")
      i = j + 1
    } else if (src[lt + 1] === "/") {
      const m = /^<\/([A-Za-z_][\w:.-]*)\s*>/.exec(src.slice(lt, lt + 300))
      if (!m) return err(lt, "malformed closing tag")
      const open = stack.pop()
      if (!open) return err(lt, `closing tag </${m[1]}> without an opening tag`)
      if (open.name !== m[1]) {
        const o = lineCol(src, open.at)
        return err(lt, `</${m[1]}> does not match <${open.name}> opened at line ${o.line}`)
      }
      i = lt + m[0].length
    } else {
      const nm = /^<([A-Za-z_][\w:.-]*)/.exec(src.slice(lt, lt + 300))
      if (!nm) return err(lt, `"<" is not a tag (use &lt;)`)
      if (!stack.length && root) return err(lt, "more than one root element")
      let j = lt + nm[0].length
      const seen = new Set()
      for (;;) {
        while (j < src.length && /\s/.test(src[j])) j++
        if (j >= src.length) return err(lt, `unclosed tag <${nm[1]}`)
        if (src[j] === ">") {
          stack.push({ name: nm[1], at: lt })
          if (stack.length === 1) root++
          j++
          break
        }
        if (src[j] === "/" && src[j + 1] === ">") {
          if (!stack.length) root++
          j += 2
          break
        }
        const an = /^([A-Za-z_][\w:.-]*)\s*=\s*/.exec(src.slice(j, j + 300))
        if (!an) return err(j, `bad attribute syntax in <${nm[1]}>`)
        if (seen.has(an[1])) return err(j, `duplicate attribute "${an[1]}" in <${nm[1]}>`)
        seen.add(an[1])
        j += an[0].length
        const q = src[j]
        if (q !== '"' && q !== "'") return err(j, `attribute "${an[1]}" value must be quoted`)
        const end = src.indexOf(q, j + 1)
        if (end < 0) return err(j, `unclosed attribute value for "${an[1]}"`)
        const val = src.slice(j + 1, end)
        if (val.includes("<")) return err(j, `"<" inside attribute "${an[1]}" (use &lt;)`)
        j = end + 1
      }
      i = j
    }
  }
  if (stack.length) {
    const open = stack[stack.length - 1]
    return err(open.at, `<${open.name}> is never closed`)
  }
  if (!root) return { ok: true, note: "no root element" }
  return { ok: true }
}

/** JS/TS syntax via Bun.Transpiler (in-process). Returns undefined when not running on Bun. */
export function checkScriptInProcess(text, ext) {
  const Bun = globalThis.Bun
  if (!Bun?.Transpiler) return undefined
  try {
    new Bun.Transpiler({ loader: SCRIPT_LOADER[ext] || "jsx" }).transformSync(text)
    return { ok: true }
  } catch (e) {
    const list = Array.isArray(e?.errors) && e.errors.length ? e.errors : [e]
    return {
      ok: false,
      errors: list.map((x) => {
        const p = x?.position
        return `${p ? `line ${p.line}, col ${p.column}: ` : ""}${x?.message ?? x}${p?.lineText ? `\n    ${String(p.lineText).trim().slice(0, 160)}` : ""}`
      }),
    }
  }
}

// ---------------------------------------------------------------------------
// external checkers
// ---------------------------------------------------------------------------

/** Runs a command without a shell. Resolves { code, out, timedOut, missing }. Never rejects. */
export function run(cmd, args, { cwd, timeoutMs = 10000, env, input } = {}) {
  return new Promise((resolve) => {
    let child
    try {
      child = execFile(
        cmd,
        args,
        { cwd, timeout: timeoutMs, killSignal: "SIGKILL", windowsHide: true, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: "1", DOTNET_NOLOGO: "1", ...env } },
        (error, stdout, stderr) => {
          const out = `${stdout ?? ""}${stderr ? `\n${stderr}` : ""}`.trim()
          if (error?.code === "ENOENT") return resolve({ code: -1, out, missing: true })
          if (error && (error.killed || error.signal === "SIGKILL") && !Number.isInteger(error.code)) return resolve({ code: -1, out, timedOut: true })
          resolve({ code: error ? (Number.isInteger(error.code) ? error.code : 1) : 0, out })
        },
      )
    } catch (e) {
      return resolve({ code: -1, out: String(e?.message ?? e), missing: e?.code === "ENOENT" })
    }
    child.stdin?.on("error", () => {})
    child.stdin?.end(input)
  })
}

const missingBins = new Set()
async function runFirst(candidates, opts) {
  for (const [cmd, args] of candidates) {
    if (missingBins.has(cmd)) continue
    const r = await run(cmd, args, opts)
    if (r.missing) {
      missingBins.add(cmd)
      continue
    }
    return { ...r, cmd }
  }
  return { missing: true }
}

/** Nearest project file (.csproj for .cs ...) walking up at most `maxUp` folders, never above `stopAt`. */
export async function nearestProject(file, projExt, { maxUp = 5, stopAt } = {}) {
  let dir = path.dirname(file)
  const stop = stopAt ? path.resolve(stopAt) : undefined
  for (let i = 0; i <= maxUp; i++) {
    let names = []
    try {
      names = await readdir(dir)
    } catch {}
    const proj = names.filter((n) => n.toLowerCase().endsWith(projExt)).sort()
    if (proj.length) return path.join(dir, proj[0])
    if (stop && path.resolve(dir) === stop) break
    const up = path.dirname(dir)
    if (up === dir) break
    dir = up
  }
  return undefined
}

/** Compact error lines from dotnet build output: unique "error XX1234" lines, paths made relative. */
export function dotnetErrors(out, root, maxLines = 15) {
  const seen = new Set()
  const lines = []
  for (const raw of String(out).split(/\r?\n/)) {
    if (!/\berror\s+[A-Z]{1,4}\d{2,5}\b/.test(raw) && !/:\s*error\s*:/.test(raw)) continue
    let line = raw.trim().replace(/\s*\[[^\]]*\.(?:cs|vb|fs)proj(?:::[^\]]*)?\]\s*$/i, "")
    if (root) line = line.split(root + path.sep).join("").split(root.replace(/\\/g, "/") + "/").join("")
    if (seen.has(line)) continue
    seen.add(line)
    lines.push(line)
  }
  return { lines: lines.slice(0, maxLines), total: lines.length }
}

const PY_SNIPPET = "import ast,sys\nsrc=open(sys.argv[1],'rb').read()\nast.parse(src,sys.argv[1])"

// ---------------------------------------------------------------------------
// verifier
// ---------------------------------------------------------------------------

export function kindOf(file) {
  const base = path.basename(file)
  const ext = path.extname(base).toLowerCase()
  if (JSON_EXT.has(ext)) return { kind: "json", jsonc: JSONC_EXT.has(ext) || JSONC_NAMES.test(base) }
  if (SCRIPT_LOADER[ext]) return { kind: "script", ext }
  if (XML_EXT.has(ext)) return { kind: "xml" }
  if (DOTNET_EXT[ext]) return { kind: "dotnet", projExt: DOTNET_EXT[ext] }
  if (PY_EXT.has(ext)) return { kind: "python" }
  return undefined
}

function isBinary(buf) {
  const n = Math.min(buf.length, 8000)
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true
  return false
}

export function createVerifier({ root = () => process.cwd(), config = readConfig() } = {}) {
  const state = { checks: 0, passed: 0, failed: 0, skipped: 0, recent: [], lastBuild: new Map(), building: new Map() }
  const rel = (f) => {
    const r = path.relative(root(), f)
    return r && !r.startsWith("..") && !path.isAbsolute(r) ? r.split(path.sep).join("/") : f
  }
  const record = (file, r) => {
    state.checks++
    if (r.skipped) state.skipped++
    else if (r.ok) state.passed++
    else state.failed++
    state.recent.push({ at: new Date().toISOString(), file: rel(file), checker: r.checker, ok: r.ok, skipped: r.skipped || undefined, ms: r.ms, summary: r.ok ? r.note || "ok" : (r.errors || [])[0] })
    if (state.recent.length > 50) state.recent.shift()
    return r
  }

  async function dotnetBuild(file, kind, { force }) {
    if (!config.dotnet) return { ok: true, skipped: "dotnet check off (OPENCODE_AUTOVERIFY_DOTNET=off)", checker: "dotnet" }
    if (missingBins.has("dotnet")) return { ok: true, skipped: "dotnet not installed", checker: "dotnet" }
    const proj = await nearestProject(file, kind.projExt, { maxUp: 5, stopAt: root() })
    if (!proj) return { ok: true, skipped: `no ${kind.projExt} within 5 folders`, checker: "dotnet" }
    const running = state.building.get(proj)
    if (running) return running // a build of this project is already running: share its result
    const last = state.lastBuild.get(proj)
    if (!force && last && Date.now() - last.at < config.dotnetCooldownMs && last.ok)
      return { ok: true, skipped: `${path.basename(proj)} built ${Math.round((Date.now() - last.at) / 1000)}s ago (cooldown); call verify_file to force`, checker: "dotnet" }
    const p = (async () => {
      const r = await run("dotnet", ["build", proj, "--no-restore", "--no-dependencies", "-v", "q", "-nologo", "-clp:NoSummary;ErrorsOnly"], { cwd: path.dirname(proj), timeoutMs: config.dotnetTimeoutMs })
      if (r.missing) {
        missingBins.add("dotnet")
        return { ok: true, skipped: "dotnet not installed", checker: "dotnet" }
      }
      if (r.timedOut) return { ok: true, skipped: `dotnet build of ${path.basename(proj)} took > ${config.dotnetTimeoutMs / 1000}s and was stopped (raise OPENCODE_AUTOVERIFY_DOTNET_TIMEOUT)`, checker: "dotnet" }
      if (/NETSDK1004|assets file .* not found|project\.assets\.json/i.test(r.out) && r.code !== 0)
        return { ok: true, skipped: `${path.basename(proj)} is not restored yet (run dotnet restore once)`, checker: "dotnet" }
      const ok = r.code === 0
      state.lastBuild.set(proj, { at: Date.now(), ok })
      if (ok) return { ok: true, checker: "dotnet", note: `dotnet build ${rel(proj)} ok` }
      const { lines, total } = dotnetErrors(r.out, path.dirname(root()) === root() ? undefined : root(), config.maxLines)
      return { ok: false, checker: "dotnet", project: rel(proj), errors: lines.length ? lines : String(r.out).split(/\r?\n/).filter(Boolean).slice(-config.maxLines), more: Math.max(0, total - lines.length) }
    })()
    state.building.set(proj, p)
    try {
      return await p
    } finally {
      state.building.delete(proj)
    }
  }

  async function verify(fileIn, { force = false } = {}) {
    const t0 = Date.now()
    const file = path.resolve(root(), String(fileIn))
    const kind = kindOf(file)
    if (!kind) return { ok: true, skipped: "no checker for this file type", checker: "none" }
    const r = rel(file)
    if (!force && (r === file || r.startsWith("../"))) return { ok: true, skipped: "outside the workspace", checker: kind.kind }
    let st
    try {
      st = await stat(file)
    } catch {
      return { ok: true, skipped: "file does not exist (deleted?)", checker: kind.kind }
    }
    if (!st.isFile()) return { ok: true, skipped: "not a file", checker: kind.kind }
    if (st.size > config.maxBytes) return record(file, { ok: true, skipped: `larger than ${Math.round(config.maxBytes / 1024)} KB`, checker: kind.kind })
    const buf = await readFile(file)
    if (isBinary(buf)) return record(file, { ok: true, skipped: "binary file", checker: kind.kind })
    const text = buf.toString("utf8")
    let res
    if (kind.kind === "json") res = { ...checkJson(text, { jsonc: kind.jsonc }), checker: kind.jsonc ? "jsonc" : "json" }
    else if (kind.kind === "xml") res = { ...checkXml(text), checker: "xml" }
    else if (kind.kind === "script") {
      res = checkScriptInProcess(text, kind.ext)
      if (res) res.checker = "bun-transpiler"
      else if (/^\.(?:js|mjs|cjs)$/.test(kind.ext)) {
        const node = process.execPath && /node(?:\.exe)?$/i.test(process.execPath) ? process.execPath : "node"
        let r2 = await run(node, ["--check", file], { timeoutMs: config.timeoutMs })
        // ESM syntax in a .js file without "type": "module": check it as a module via stdin
        if (r2.code && /Cannot use import statement outside a module|Unexpected token 'export'|await is only valid/.test(r2.out))
          r2 = await run(node, ["--input-type=module", "--check"], { timeoutMs: config.timeoutMs, input: text })
        if (r2.missing) res = { ok: true, skipped: "node not installed", checker: "node" }
        else if (r2.timedOut) res = { ok: true, skipped: "node --check timed out", checker: "node" }
        else if (r2.code === 0) res = { ok: true, checker: "node --check" }
        else if (/Unexpected token '<'/.test(r2.out)) res = { ok: true, skipped: "looks like JSX (node cannot check it)", checker: "node --check" }
        else res = { ok: false, checker: "node --check", errors: r2.out.split(/\r?\n/).filter((l) => l.trim() && !/^\s+at /.test(l) && !/^Node\.js v/.test(l)).slice(0, config.maxLines) }
      } else {
        const r2 = await runFirst([["bun", ["build", "--no-bundle", file]]], { timeoutMs: config.timeoutMs })
        if (r2.missing) res = { ok: true, skipped: "no TypeScript checker outside Bun (install bun)", checker: "bun" }
        else if (r2.timedOut) res = { ok: true, skipped: "bun build timed out", checker: "bun" }
        else res = r2.code === 0 ? { ok: true, checker: "bun build" } : { ok: false, checker: "bun build", errors: r2.out.split(/\r?\n/).filter((l) => /error|^\s*\d+\s*\|/i.test(l)).slice(0, config.maxLines) }
      }
    } else if (kind.kind === "python") {
      const r2 = await runFirst([["python3", ["-c", PY_SNIPPET, file]], ["python", ["-c", PY_SNIPPET, file]], ["py", ["-3", "-c", PY_SNIPPET, file]]], { timeoutMs: config.timeoutMs })
      if (r2.missing) res = { ok: true, skipped: "python not installed", checker: "python" }
      else if (r2.timedOut) res = { ok: true, skipped: "python check timed out", checker: "python" }
      else if (r2.code === 0) res = { ok: true, checker: `${r2.cmd} ast.parse` }
      else {
        const lines = r2.out.split(/\r?\n/).filter((l) => l.trim() && !/^Traceback|^\s+File "<string>"|^\s+File ".*ast\.py"|^\s+return compile/.test(l))
        res = { ok: false, checker: `${r2.cmd} ast.parse`, errors: lines.slice(-Math.min(config.maxLines, 5)) }
      }
    } else if (kind.kind === "dotnet") res = await dotnetBuild(file, kind, { force })
    res.ms = Date.now() - t0
    if (res.errors) res.errors = res.errors.slice(0, config.maxLines).map((l) => (l.length > 400 ? l.slice(0, 400) + "…" : l))
    return record(file, res)
  }

  function report(file, r) {
    const f = rel(path.resolve(root(), file))
    if (r.skipped) return `[auto-verify] ${f}: skipped (${r.skipped})`
    if (r.ok) return `[auto-verify] ✓ ${f}: ${r.note || `${r.checker} ok`} (${r.ms} ms)`
    return [
      `[auto-verify] ✗ ${f} has ${r.checker === "dotnet" ? `build errors (dotnet build ${r.project})` : `${r.checker} errors`}. Fix them before you continue or report done:`,
      ...r.errors.map((e) => `  ${e}`),
      ...(r.more ? [`  … and ${r.more} more`] : []),
    ].join("\n")
  }

  return { state, verify, report, config }
}

export function editedFiles(tool, input) {
  if (!input || typeof input !== "object") return []
  const out = []
  for (const k of ["path", "filePath", "file_path", "file", "target"]) if (typeof input[k] === "string" && input[k]) out.push(input[k])
  if (Array.isArray(input.edits)) for (const e of input.edits) if (e && typeof e.path === "string") out.push(e.path)
  for (const key of ["patch", "patchText", "input", "diff"]) {
    if (typeof input[key] !== "string") continue
    const text = input[key]
    for (const m of text.matchAll(/^\*\*\* (?:Add|Update) File: (.+)$/gm)) out.push(m[1].trim())
    for (const m of text.matchAll(/^\*\*\* Move to: (.+)$/gm)) out.push(m[1].trim())
    for (const m of text.matchAll(/^\+\+\+ (?:b\/)?(.+?)\s*$/gm)) if (m[1] !== "/dev/null") out.push(m[1].trim())
  }
  return [...new Set(out)]
}

export function appendToResult(result, note) {
  const r = result && typeof result === "object" ? result : {}
  if (Array.isArray(r.content)) return { ...r, content: [...r.content, { type: "text", text: note }] }
  if (typeof r.content === "string") return { ...r, content: `${r.content}\n\n${note}` }
  if (typeof r.output === "string" && r.content === undefined) return { ...r, output: `${r.output}\n\n${note}` }
  return { ...r, content: note }
}

export function defineTools(verifier) {
  return [
    {
      name: "verify_file",
      description:
        "Check a file right now with the same fast checks auto-verify runs after edits: JSON/JSONC parse, JS/TS syntax, XML well-formedness (.csproj/.xaml/.config/...), Python syntax, or a targeted `dotnet build <nearest .csproj> --no-restore --no-dependencies` for .cs/.vb/.fs (ignores the cooldown). Never builds a whole solution.",
      input: { type: "object", properties: { path: { type: "string", description: "File to check (relative to the project or absolute)." } }, required: ["path"], additionalProperties: false },
      async execute(input) {
        const r = await verifier.verify(input.path, { force: true })
        return { content: verifier.report(input.path, r) }
      },
    },
    {
      name: "verify_status",
      description: "Show auto-verify settings, pass/fail/skip counts and the most recent checks.",
      input: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 50, description: "Recent checks to show (default 10)." } }, additionalProperties: false },
      async execute(input) {
        const s = verifier.state
        const c = verifier.config
        const recent = s.recent.slice(-(input?.limit ?? 10))
        return {
          content: [
            `auto-verify: automatic checks ${c.auto ? "on" : "off"}; dotnet build ${c.dotnet ? `on (timeout ${c.dotnetTimeoutMs / 1000}s, cooldown ${c.dotnetCooldownMs / 1000}s)` : "off"}; max ${c.maxLines} error lines; files > ${Math.round(c.maxBytes / 1024)} KB skipped.`,
            `checks: ${s.checks} (passed ${s.passed}, failed ${s.failed}, skipped ${s.skipped})`,
            ...(recent.length ? ["recent:", ...recent.map((r) => `  ${r.ok ? (r.skipped ? "-" : "✓") : "✗"} ${r.file}  [${r.checker}${r.ms !== undefined ? `, ${r.ms} ms` : ""}]  ${r.skipped ? `skipped: ${r.skipped}` : r.summary || ""}`)] : ["no checks yet"]),
          ].join("\n"),
        }
      },
    },
  ]
}

export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    const config = readConfig(ctx?.options || {}, process.env)
    const root = () => ctx?.location?.directory || process.cwd()
    const verifier = createVerifier({ root, config })

    await ctx.tool.transform((editor) => {
      for (const tool of gateTools(PLUGIN_ID, defineTools(verifier))) editor.add({ ...tool, options: { codemode: false } })
    })

    await ctx.session.hook("context", async (event) => {
      if (!pluginEnabled(PLUGIN_ID)) hideTools(event, TOOL_NAMES)
    })

    await ctx.tool.hook("execute.after", async (event) => {
      if (!config.auto || event.status !== "completed" || !EDIT_TOOLS.has(event.tool) || !pluginEnabled(PLUGIN_ID)) return
      try {
        const notes = []
        for (const file of editedFiles(event.tool, event.input).slice(0, 8)) {
          const r = await verifier.verify(file)
          if (!r.ok) notes.push(verifier.report(file, r))
          else if (config.reportOk && !r.skipped) notes.push(verifier.report(file, r))
        }
        if (notes.length) event.result = appendToResult(event.result, notes.join("\n"))
      } catch (error) {
        console.error(`[${PLUGIN_ID}] check skipped:`, error?.message ?? error)
      }
    })
  },
}
