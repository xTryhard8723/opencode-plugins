// opencode-plugin-manager shared core: plugin discovery, toggle state, native config edits.
// Zero dependencies; used by server.js (agent tools + skill router) and tui.js (/pm dialog).
//
// Two ways to switch a plugin off, both live (no restart), both verified against @opencode/cli 2.4.2:
//   soft  plugins that carry the "opencode-plugin-manager:soft-toggle" contract (every plugin in this
//         repo) read <config>/plugins-state.json on each hook call: listed in "disabled" = they stay loaded
//         but go quiet and hide their tools. Takes effect within ~250 ms.
//   hard  any other plugin (third-party, npm): the manager adds "-<plugin id>" to the "plugins" array of the
//         global opencode.json(c). That is OpenCode's own remove operation; the plugin supervisor watches
//         the config and unloads the plugin within ~1 s (re-enabling removes the entry and it loads again).
// New plugins dropped into a plugins folder are discovered automatically (OpenCode hot-loads them too).

import os from "node:os"
import path from "node:path"
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs"

export const SOFT_MARKER = "opencode-plugin-manager:soft-toggle"
export const MANAGER_ID = "plugin-manager"
/** Virtual features that live inside other plugins but have their own switch. */
export const FEATURES = [{ id: "skill-router", title: "Skill router", description: "Suggests the matching skill for each prompt (part of plugin-manager)", mode: "soft", owner: MANAGER_ID }]

export function configDir(env = process.env) {
  if (env.OPENCODE_CONFIG_DIR) return path.resolve(env.OPENCODE_CONFIG_DIR)
  if (env.XDG_CONFIG_HOME) return path.join(env.XDG_CONFIG_HOME, "opencode")
  return path.join(os.homedir(), ".config", "opencode")
}

export function statePath(env = process.env) {
  return env.OPENCODE_PLUGINS_STATE ? path.resolve(env.OPENCODE_PLUGINS_STATE) : path.join(configDir(env), "plugins-state.json")
}

export function readState(env = process.env) {
  try {
    const j = JSON.parse(readFileSync(statePath(env), "utf8"))
    return { version: 1, disabled: Array.isArray(j.disabled) ? j.disabled.map(String) : [], hard: Array.isArray(j.hard) ? j.hard.map(String) : [], updated: j.updated }
  } catch {
    return { version: 1, disabled: [], hard: [] }
  }
}

function writeAtomic(file, text) {
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, text)
  renameSync(tmp, file)
}

export function writeState(mutate, env = process.env) {
  const s = readState(env)
  mutate(s)
  s.disabled = [...new Set(s.disabled)].sort()
  s.hard = [...new Set(s.hard)].sort()
  s.updated = new Date().toISOString()
  writeAtomic(statePath(env), JSON.stringify(s, null, 2) + "\n")
  return s
}

// ---------------------------------------------------------------------------
// opencode.json(c) "plugins" array edits (JSONC-safe: comments outside the array are kept)
// ---------------------------------------------------------------------------

export function globalConfigFile(env = process.env) {
  const dir = configDir(env)
  for (const name of ["opencode.json", "opencode.jsonc"]) if (existsSync(path.join(dir, name))) return path.join(dir, name)
  return path.join(dir, "opencode.json")
}

/** Removes // and /* *\/ comments and trailing commas, respecting strings. */
export function stripJsonc(text) {
  let out = ""
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '"') {
      let j = i + 1
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1
      out += text.slice(i, j + 1)
      i = j
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++
      out += "\n"
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2)
      i = end < 0 ? text.length : end + 1
    } else out += c
  }
  return out.replace(/,(\s*[}\]])/g, "$1")
}

/** [start, end) of the top-level "plugins" array value in JSONC text, or undefined. */
function pluginsArraySpan(text) {
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '"') {
      let j = i + 1
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1
      const key = text.slice(i + 1, j)
      i = j
      if (depth === 1 && key === "plugins") {
        let k = j + 1
        while (k < text.length && /\s/.test(text[k])) k++
        if (text[k] !== ":") continue
        k++
        while (k < text.length && /\s/.test(text[k])) k++
        if (text[k] !== "[") return undefined
        let d = 0
        for (let e = k; e < text.length; e++) {
          const ch = text[e]
          if (ch === '"') {
            let q = e + 1
            while (q < text.length && text[q] !== '"') q += text[q] === "\\" ? 2 : 1
            e = q
          } else if (ch === "/" && text[e + 1] === "/") {
            while (e < text.length && text[e] !== "\n") e++
          } else if (ch === "/" && text[e + 1] === "*") {
            const end = text.indexOf("*/", e + 2)
            if (end < 0) return undefined
            e = end + 1
          } else if (ch === "[") d++
          else if (ch === "]" && --d === 0) return [k, e + 1]
        }
        return undefined
      }
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2)
      if (end < 0) return undefined
      i = end + 1
    } else if (c === "{" || c === "[") depth++
    else if (c === "}" || c === "]") depth--
  }
  return undefined
}

/** Returns new config text with the "plugins" array transformed by fn(array) -> array. */
export function editPlugins(text, fn) {
  const src = text && text.trim() ? text : "{}\n"
  const data = JSON.parse(stripJsonc(src))
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("config is not a JSON object")
  const before = Array.isArray(data.plugins) ? data.plugins : []
  const after = fn([...before])
  if (JSON.stringify(after) === JSON.stringify(before)) return src
  const value = JSON.stringify(after)
  const span = pluginsArraySpan(src)
  if (span) return src.slice(0, span[0]) + value + src.slice(span[1])
  const open = src.indexOf("{")
  const empty = Object.keys(data).length === 0
  return src.slice(0, open + 1) + `\n  "plugins": ${value}${empty ? "\n" : ","}` + src.slice(open + 1)
}

/** Plugin ids removed with "-<id>" in the global config. */
export function hardDisabled(env = process.env) {
  try {
    const data = JSON.parse(stripJsonc(readFileSync(globalConfigFile(env), "utf8")))
    return (Array.isArray(data.plugins) ? data.plugins : []).filter((e) => typeof e === "string" && e.startsWith("-") && e.length > 1).map((e) => e.slice(1))
  } catch {
    return []
  }
}

export function setHard(id, enabled, env = process.env) {
  const file = globalConfigFile(env)
  const text = existsSync(file) ? readFileSync(file, "utf8") : ""
  const next = editPlugins(text, (list) => {
    const rest = list.filter((e) => e !== `-${id}`)
    return enabled ? rest : [...rest, `-${id}`]
  })
  if (next !== text) writeAtomic(file, next)
  return file
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

function entrySource(abs) {
  try {
    const st = statSync(abs)
    if (st.isFile()) return { file: abs, text: readFileSync(abs, "utf8") }
    if (st.isDirectory()) {
      for (const n of ["server.js", "server.ts", "server.mjs", "index.js", "index.ts", "tui.js", "tui.ts"]) {
        const f = path.join(abs, n)
        if (existsSync(f)) return { file: f, text: readFileSync(f, "utf8"), dir: true, tui: existsSync(path.join(abs, "tui.js")) || existsSync(path.join(abs, "tui.ts")) }
      }
    }
  } catch {}
  return undefined
}

/** Plugin id from source: const PLUGIN_ID = "x" or export default { id: "x" }. */
export function sourceId(text) {
  const c = /\b(?:const|let|var)\s+PLUGIN_ID\s*=\s*["'`]([^"'`]+)["'`]/.exec(text)
  if (c) return c[1]
  const d = /export\s+default\s+(?:\w+\.define\(\s*)?\{[\s\S]{0,400}?\bid\s*:\s*["'`]([^"'`]+)["'`]/.exec(text)
  return d ? d[1] : undefined
}

function sourceTitle(text) {
  const m = /^\s*\/\/\s*([^\n]{3,160})/.exec(text)
  return m ? m[1].replace(/^opencode-[\w-]+:\s*/i, "").trim() : ""
}

/** Plugin folders OpenCode scans: plugin/ and plugins/ in the global config dir and in <project>/.opencode. */
export function pluginDirs({ projectDir, env = process.env } = {}) {
  const roots = [configDir(env)]
  if (projectDir) roots.push(path.join(projectDir, ".opencode"))
  return roots.flatMap((r) => ["plugin", "plugins"].map((d) => path.join(r, d)))
}

/**
 * Every plugin in the plugin folders + live server state (optional).
 * Returns [{ id, title, file, scope, mode: "soft"|"hard", enabled, status, tui }] sorted by id.
 */
export function discover({ projectDir, live = [], env = process.env } = {}) {
  const state = readState(env)
  const hard = new Set(hardDisabled(env))
  const seen = new Map()
  for (const dir of pluginDirs({ projectDir, env })) {
    let entries = []
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(dir, e.name)
      if (!e.isDirectory() && !/\.(?:js|ts|mjs)$/.test(e.name)) continue
      const src = entrySource(abs)
      if (!src) continue
      const id = sourceId(src.text) || e.name.replace(/\.(?:js|ts|mjs)$/, "")
      if (seen.has(id)) continue
      seen.set(id, {
        id,
        title: sourceTitle(src.text),
        file: abs,
        scope: dir.startsWith(configDir(env)) ? "global" : "project",
        mode: src.text.includes(SOFT_MARKER) ? "soft" : "hard",
        tui: Boolean(src.tui),
      })
    }
  }
  // live plugins from GET /api/plugin (npm packages, plugins configured by path, ...)
  for (const p of live) {
    if (!p?.id || p.source?.type === "builtin") continue
    const cur = seen.get(p.id)
    if (cur) {
      cur.status = p.state?.status
      cur.error = p.state?.error
    } else seen.set(p.id, { id: p.id, title: "", file: p.source?.path || p.source?.target || "", scope: p.source?.type || "package", mode: "hard", status: p.state?.status, error: p.state?.error })
  }
  for (const id of hard) if (!seen.has(id)) seen.set(id, { id, title: "", file: "", scope: "config", mode: "hard", status: "removed" })
  const list = [...seen.values()]
  if (seen.has(MANAGER_ID)) for (const f of FEATURES) list.push({ ...f, file: seen.get(MANAGER_ID).file, scope: "feature", status: seen.get(MANAGER_ID).status })
  for (const p of list) {
    p.enabled = p.mode === "soft" ? !state.disabled.includes(p.id) && !hard.has(p.id) : !hard.has(p.id)
    if (!p.status) p.status = p.enabled ? (live.length ? "not loaded" : "unknown") : "disabled"
    if (p.id === MANAGER_ID) p.locked = true // cannot be switched off from inside itself
    if (p.mode === "hard" && hard.has(p.id)) p.status = "removed (opencode.json)"
  }
  return list.sort((a, b) => (a.scope === "feature") - (b.scope === "feature") || a.id.localeCompare(b.id))
}

/** Switches a plugin or feature on/off with the right mechanism. Returns a human-readable result. */
export function setEnabled(id, enabled, { projectDir, live = [], env = process.env } = {}) {
  const all = discover({ projectDir, live, env })
  const p = all.find((x) => x.id === id) || all.find((x) => x.id.toLowerCase() === String(id).toLowerCase())
  if (!p) return { ok: false, message: `No plugin "${id}". Known: ${all.map((x) => x.id).join(", ") || "none"}` }
  if (p.id === MANAGER_ID && !enabled) return { ok: false, message: "The plugin manager cannot switch itself off here; remove manager/ from the plugins folder instead." }
  if (p.mode === "soft") {
    writeState((s) => {
      s.disabled = enabled ? s.disabled.filter((x) => x !== p.id) : [...s.disabled, p.id]
    }, env)
    if (enabled && hardDisabled(env).includes(p.id)) setHard(p.id, true, env)
    return { ok: true, plugin: p, mode: "soft", message: `${p.id} ${enabled ? "enabled" : "disabled"} (soft, instant: ${statePath(env)})` }
  }
  const file = setHard(p.id, enabled, env)
  writeState((s) => {
    s.hard = enabled ? s.hard.filter((x) => x !== p.id) : [...s.hard, p.id]
  }, env)
  return { ok: true, plugin: p, mode: "hard", message: `${p.id} ${enabled ? "enabled" : "disabled"} (hard: ${enabled ? "removed" : "added"} "-${p.id}" in ${file}; OpenCode reloads plugins in ~1 s)` }
}

export function formatList(list) {
  if (!list.length) return "No plugins found in the plugin folders."
  return list
    .map((p) => `${p.enabled ? "[on] " : "[off]"} ${p.id.padEnd(16)} ${p.mode.padEnd(4)} ${String(p.status || "").padEnd(10)} ${p.scope}${p.title ? `  — ${p.title.slice(0, 90)}` : ""}`)
    .join("\n")
}
