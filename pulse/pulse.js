// opencode-pulse: git time-travel checkpoints and session telemetry for OpenCode 2.x, in one drop-in file.
//
// What it does (all local, no npm install, no build, no server, no LLM calls):
//   1. Non-destructive git checkpoints. A checkpoint is a real git commit of the whole working tree,
//      tracked AND untracked files (.gitignore is respected), built with a throw-away index:
//        GIT_INDEX_FILE=<tmp> git add -A  ->  git write-tree  ->  git commit-tree  ->  refs/opencode-pulse/<id>
//      Your working tree, your index (staged changes), your branch, HEAD and `git stash list` are never
//      touched. The hidden ref keeps the snapshot safe from `git gc`; metadata lives in
//      .git/opencode-pulse-checkpoints.json (never committed).
//   2. Automatic checkpoint before the first file change of every prompt (so every agent turn can be undone).
//   3. Diff and restore against any checkpoint, for single files or the whole tree. A restore first takes a
//      safety checkpoint of the current state, so a restore can itself be undone.
//   4. Session telemetry: tool calls, durations, errors, files modified, model requests and approximate
//      context size, per session.
//
// Tools: pulse_checkpoint, pulse_checkpoints, pulse_diff, pulse_restore, pulse_stats.
//
// OpenCode 2 contract used here (verified against @opencode/cli 2.4.2):
//   export default { id, setup(ctx) }                                       <- what Plugin.define() returns
//   ctx.tool.transform(editor => editor.add({ name, description, input, execute, options }))
//   ctx.tool.hook("execute.before", e => { e.id, e.tool, e.input, e.sessionID })
//   ctx.tool.hook("execute.after",  e => { e.id, e.tool, e.status, e.error })
//   ctx.session.hook("context", e => { e.sessionID, e.system, e.messages, e.tools })  <- every model request
//   ctx.session.hook("prompt",  e => { e.sessionID })                                 <- every user prompt
//
// Config (environment variables or plugin options):
//   OPENCODE_PULSE_AUTO_CHECKPOINT  auto (default) | on | off   automatic checkpoint before the first change of
//                                   each prompt (OPENCODE_PULSE_AUTO is the old name and still works).
//                                   "auto" = on, except in huge repositories, where it pauses itself:
//   OPENCODE_PULSE_MAX_FILES        tracked files above which "auto" pauses (default 5000)
//   OPENCODE_PULSE_MAX_PROJECTS     .csproj/.fsproj/.vbproj files above which "auto" pauses (default 20)
//   OPENCODE_PULSE_MAX_MS           an automatic checkpoint slower than this pauses "auto" (default 2000)
//   OPENCODE_PULSE_KEEP             max checkpoints kept (default 100; automatic ones are pruned first)
// Manual pulse_checkpoint / pulse_restore always work. pulse_stats shows whether auto is active and why not.
//
// Install: copy this one file into ~/.config/opencode/plugins/ (or <project>/.opencode/plugins/)
// and restart OpenCode. Requires git 2.23+ on PATH.

import path from "node:path"
import { execFile } from "node:child_process"
import { readFile, writeFile, rename, rm, copyFile, unlink } from "node:fs/promises"
import { existsSync } from "node:fs"
import { randomBytes } from "node:crypto"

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


const PLUGIN_ID = "pulse"
const META_FILE = "opencode-pulse-checkpoints.json"
const REF_PREFIX = "refs/opencode-pulse/"
const IDENTITY = { GIT_AUTHOR_NAME: "opencode-pulse", GIT_AUTHOR_EMAIL: "pulse@opencode.local", GIT_COMMITTER_NAME: "opencode-pulse", GIT_COMMITTER_EMAIL: "pulse@opencode.local" }
export const WRITE_TOOLS = new Set(["write", "edit", "multiedit", "apply_patch", "patch"])
// Shell commands that obviously change files (an auto-checkpoint is taken before them, too).
const MUTATING_SHELL = /(?:^|[;&|]\s*|\s)(?:rm|mv|cp|sed\s+-i|perl\s+-pi|truncate|tee|git\s+(?:checkout|switch|reset|restore|clean|stash|rebase|merge|pull|cherry-pick|revert|am|apply)|npm\s+(?:i|install|ci|update|uninstall)|pnpm\s+(?:i|install|add|remove|update)|yarn(?:\s+(?:add|remove|install|upgrade))?|bun\s+(?:i|install|add|remove|update)|pip\s+install|cargo\s+(?:add|update)|go\s+(?:get|mod\s+tidy)|dotnet\s+(?:add|remove|new|format)|prettier\s+--write|eslint\s+--fix)\b|(?:^|[^>&0-9])>{1,2}\s*[^&\s]/

// ---------------------------------------------------------------------------
// git plumbing
// ---------------------------------------------------------------------------

export function git(args, { cwd, env, input, buffer = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      args,
      { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", ...env }, maxBuffer: 256 * 1024 * 1024, encoding: buffer ? "buffer" : "utf8", windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          error.message = `git ${args.join(" ")} failed: ${String(stderr || error.message).trim()}`
          return reject(error)
        }
        resolve(buffer ? stdout : String(stdout))
      },
    )
    if (input !== undefined) child.stdin.end(input)
  })
}

export async function repoInfo(cwd) {
  try {
    const out = await git(["rev-parse", "--show-toplevel", "--absolute-git-dir"], { cwd })
    const [top, gitDir] = out.trim().split(/\r?\n/)
    return { top: path.resolve(top), gitDir: path.resolve(gitDir) }
  } catch {
    return undefined
  }
}

async function headCommit(repo) {
  try {
    return (await git(["rev-parse", "--verify", "-q", "HEAD"], { cwd: repo.top })).trim() || undefined
  } catch {
    return undefined
  }
}

async function branchName(repo) {
  try {
    return (await git(["symbolic-ref", "--short", "-q", "HEAD"], { cwd: repo.top })).trim() || undefined
  } catch {
    return undefined
  }
}

/** Snapshot of the whole working tree (tracked + untracked, .gitignore respected) as a git tree, via a temporary index. */
export async function snapshotTree(repo) {
  const tmp = path.join(repo.gitDir, `opencode-pulse-index-${process.pid}-${randomBytes(4).toString("hex")}`)
  const env = { GIT_INDEX_FILE: tmp }
  try {
    // Start from the real index so git can reuse its stat cache (fast on big repos); the real index is only read.
    const real = path.join(repo.gitDir, "index")
    if (existsSync(real)) await copyFile(real, tmp)
    await git(["add", "-A", "--", "."], { cwd: repo.top, env })
    return (await git(["write-tree"], { cwd: repo.top, env })).trim()
  } finally {
    await rm(tmp, { force: true }).catch(() => {})
  }
}

function toPathspecs(repo, cwd, paths) {
  if (!Array.isArray(paths) || !paths.length) return []
  return paths.map((p) => {
    const rel = path.relative(repo.top, path.resolve(cwd || repo.top, p)).split(path.sep).join("/")
    if (rel.startsWith("..")) throw new Error(`${p} is outside the repository`)
    return rel || "."
  })
}

/** Name-status between two trees: [{ status: "A" | "M" | "D" | "T", path }] (no rename detection). */
export async function changes(repo, fromTree, toTree, pathspecs = []) {
  const out = await git(["diff", "--name-status", "--no-renames", "-z", fromTree, toTree, "--", ...pathspecs], { cwd: repo.top })
  const parts = out.split("\0").filter(Boolean)
  const list = []
  for (let i = 0; i + 1 < parts.length; i += 2) list.push({ status: parts[i][0], path: parts[i + 1] })
  return list
}

// ---------------------------------------------------------------------------
// checkpoint store
// ---------------------------------------------------------------------------

export function createPulse({ cwd = () => process.cwd(), keep = 100, keepAuto = 40 } = {}) {
  let chain = Promise.resolve()
  const serial = (fn) => {
    const run = chain.then(fn, fn)
    chain = run.catch(() => {})
    return run
  }

  async function repo() {
    const r = await repoInfo(cwd())
    if (!r) throw new Error(`${cwd()} is not inside a git repository. Run \`git init\` first to use checkpoints.`)
    return r
  }

  const metaPath = (r) => path.join(r.gitDir, META_FILE)
  async function load(r) {
    try {
      const data = JSON.parse(await readFile(metaPath(r), "utf8"))
      return Array.isArray(data?.checkpoints) ? data.checkpoints : []
    } catch {
      return []
    }
  }
  async function save(r, list) {
    const file = metaPath(r)
    const tmp = file + ".tmp"
    await writeFile(tmp, JSON.stringify({ version: 1, checkpoints: list }, null, 2))
    await rename(tmp, file)
  }

  async function prune(r, list) {
    const drop = []
    const autos = list.filter((c) => c.auto)
    if (autos.length > keepAuto) drop.push(...autos.slice(0, autos.length - keepAuto))
    let rest = list.filter((c) => !drop.includes(c))
    if (rest.length > keep) {
      const extra = rest.slice(0, rest.length - keep)
      drop.push(...extra)
      rest = rest.slice(extra.length)
    }
    for (const c of drop) await git(["update-ref", "-d", REF_PREFIX + c.id], { cwd: r.top }).catch(() => {})
    return rest
  }

  function resolve(list, ref) {
    if (!list.length) throw new Error("No checkpoints yet. Create one with pulse_checkpoint.")
    if (ref === undefined || ref === null || ref === "" || /^(?:latest|last|head)$/i.test(String(ref))) return list[list.length - 1]
    const s = String(ref).trim()
    const n = /^#?(\d{1,4})$/.exec(s)
    if (n && Number(n[1]) >= 1 && Number(n[1]) <= list.length && !list.some((c) => c.id === s)) return list[Number(n[1]) - 1]
    const byId = list.filter((c) => c.id === s || c.id.startsWith(s) || c.commit.startsWith(s))
    if (byId.length === 1) return byId[0]
    const byLabel = list.filter((c) => c.label === s)
    if (byLabel.length) return byLabel[byLabel.length - 1]
    const fuzzy = list.filter((c) => c.label.toLowerCase().includes(s.toLowerCase()))
    if (fuzzy.length) return fuzzy[fuzzy.length - 1]
    throw new Error(`No checkpoint matches "${s}". Use pulse_checkpoints to list them.`)
  }

  async function createLocked(r, { label, auto = false, sessionID, force = false } = {}) {
    const list = await load(r)
    const tree = await snapshotTree(r)
    const last = list[list.length - 1]
    if (!force && last && last.tree === tree) return { checkpoint: last, reused: true }
    const head = await headCommit(r)
    const msg = `opencode-pulse: ${label || "checkpoint"}`
    const commit = (await git(["commit-tree", tree, ...(head ? ["-p", head] : []), "-m", msg], { cwd: r.top, env: IDENTITY })).trim()
    let id = commit.slice(0, 8)
    if (list.some((c) => c.id === id)) id = commit.slice(0, 12)
    await git(["update-ref", REF_PREFIX + id, commit], { cwd: r.top })
    const files = head ? (await changes(r, head, tree)).length : (await git(["ls-tree", "-r", "--name-only", "-z", tree], { cwd: r.top })).split("\0").filter(Boolean).length
    const cp = { id, label: label || (auto ? "auto" : "checkpoint"), auto, commit, tree, head: head || null, branch: (await branchName(r)) || null, createdAt: new Date().toISOString(), files, sessionID: sessionID || null }
    list.push(cp)
    await save(r, await prune(r, list))
    return { checkpoint: cp, reused: false }
  }

  return {
    repo,
    create: (opts) => serial(async () => createLocked(await repo(), opts)),
    list: () => serial(async () => load(await repo())),
    async diff({ checkpoint, paths, stat = false, maxChars = 12000 } = {}) {
      return serial(async () => {
        const r = await repo()
        const cp = resolve(await load(r), checkpoint)
        const now = await snapshotTree(r)
        const specs = toPathspecs(r, cwd(), paths)
        const summary = (await git(["diff", "--stat=120", "--no-renames", cp.tree, now, "--", ...specs], { cwd: r.top })).trimEnd()
        let patch = ""
        let truncated = false
        if (!stat && summary) {
          patch = await git(["diff", "--no-renames", "--no-color", cp.tree, now, "--", ...specs], { cwd: r.top })
          if (patch.length > maxChars) {
            patch = patch.slice(0, maxChars)
            truncated = true
          }
        }
        return { checkpoint: cp, summary, patch, truncated }
      })
    },
    async restore({ checkpoint, paths, sessionID } = {}) {
      return serial(async () => {
        const r = await repo()
        const cp = resolve(await load(r), checkpoint)
        const specs = toPathspecs(r, cwd(), paths)
        const safety = (await createLocked(r, { label: `auto: before restore to ${cp.id}`, auto: true, sessionID, force: true })).checkpoint
        const delta = await changes(r, cp.tree, safety.tree, specs)
        const toDelete = delta.filter((d) => d.status === "A").map((d) => d.path)
        const toRestore = delta.filter((d) => d.status !== "A").map((d) => d.path)
        for (let i = 0; i < toRestore.length; i += 100)
          await git(["restore", `--source=${cp.commit}`, "--worktree", "--", ...toRestore.slice(i, i + 100).map((p) => `:(literal)${p}`)], { cwd: r.top })
        for (const p of toDelete) await unlink(path.join(r.top, p)).catch(() => {})
        return { checkpoint: cp, safety, restored: toRestore, deleted: toDelete }
      })
    },
  }
}

// ---------------------------------------------------------------------------
// telemetry
// ---------------------------------------------------------------------------

export function createTelemetry() {
  const sessions = new Map()
  const get = (id) => {
    const key = id || "default"
    let s = sessions.get(key)
    if (!s) {
      s = { id: key, startedAt: Date.now(), prompts: 0, requests: 0, lastContextChars: 0, peakContextChars: 0, tools: new Map(), files: new Set(), errors: [], inflight: new Map(), turnPending: true, checkpoints: 0 }
      sessions.set(key, s)
    }
    return s
  }
  return {
    sessions,
    get,
    prompt(id) {
      const s = get(id)
      s.prompts++
      s.turnPending = true
    },
    request(id, event) {
      const s = get(id)
      s.requests++
      let chars = 0
      try {
        chars = JSON.stringify(event?.messages ?? []).length + JSON.stringify(event?.system ?? []).length + JSON.stringify(event?.tools ?? {}).length
      } catch {}
      s.lastContextChars = chars
      s.peakContextChars = Math.max(s.peakContextChars, chars)
    },
    before(id, callID, tool) {
      get(id).inflight.set(callID, { tool, at: Date.now() })
    },
    after(id, callID, tool, status, error, input, base) {
      const s = get(id)
      const started = s.inflight.get(callID)
      s.inflight.delete(callID)
      const ms = started ? Date.now() - started.at : 0
      const t = s.tools.get(tool) || { calls: 0, errors: 0, totalMs: 0, maxMs: 0 }
      t.calls++
      t.totalMs += ms
      t.maxMs = Math.max(t.maxMs, ms)
      if (status === "error") {
        t.errors++
        s.errors.push({ tool, at: new Date().toISOString(), message: String(error?.message ?? error ?? "error").split("\n")[0].slice(0, 200) })
        if (s.errors.length > 10) s.errors.shift()
      }
      s.tools.set(tool, t)
      const p = input?.path ?? input?.filePath ?? input?.file_path
      if (status === "completed" && WRITE_TOOLS.has(tool) && typeof p === "string") s.files.add(path.relative(base || process.cwd(), path.resolve(base || process.cwd(), p)) || p)
    },
  }
}

const fmtMs = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`)
const fmtTokens = (chars) => `~${Math.round(chars / 4).toLocaleString("en-US")} tokens (${Math.round(chars / 1024).toLocaleString("en-US")} KB)`

export function formatStats(s) {
  const tools = [...s.tools.entries()].sort((a, b) => b[1].calls - a[1].calls)
  const calls = tools.reduce((n, [, t]) => n + t.calls, 0)
  const errors = tools.reduce((n, [, t]) => n + t.errors, 0)
  const stuck = [...s.inflight.values()].filter((c) => Date.now() - c.at > 1000)
  const lines = [
    `session ${s.id}: ${Math.round((Date.now() - s.startedAt) / 60000)} min, ${s.prompts} prompt(s), ${s.requests} model request(s), ${calls} tool call(s), ${errors} error(s), ${s.checkpoints} auto-checkpoint(s)`,
    `context: last ${fmtTokens(s.lastContextChars)}, peak ${fmtTokens(s.peakContextChars)}`,
  ]
  if (tools.length) {
    lines.push("tools (calls / errors / avg / max):")
    for (const [name, t] of tools) lines.push(`  ${name.padEnd(18)} ${String(t.calls).padStart(4)} / ${String(t.errors).padStart(3)} / ${fmtMs(Math.round(t.totalMs / t.calls)).padStart(7)} / ${fmtMs(t.maxMs)}`)
    const slow = tools.slice().sort((a, b) => b[1].totalMs - a[1].totalMs)[0]
    if (slow && slow[1].totalMs > 0) lines.push(`most time spent in: ${slow[0]} (${fmtMs(slow[1].totalMs)} total)`)
  }
  if (stuck.length) lines.push(`calls stopped before running (blocked by a plugin hook such as guard, or interrupted): ${stuck.length} (${[...new Set(stuck.map((c) => c.tool))].join(", ")})`)
  lines.push(`files modified (${s.files.size}): ${s.files.size ? [...s.files].slice(0, 30).join(", ") + (s.files.size > 30 ? ", …" : "") : "none"}`)
  if (s.errors.length) lines.push("recent errors:", ...s.errors.slice(-5).map((e) => `  ${e.at} ${e.tool}: ${e.message}`))
  return lines.join("\n")
}

// ---------------------------------------------------------------------------
// agent tools
// ---------------------------------------------------------------------------

function describeCp(c, i) {
  const when = c.createdAt.replace("T", " ").slice(0, 19) + "Z"
  return `#${i + 1} ${c.id}  ${when}  ${c.auto ? "[auto] " : ""}${c.label}  (${c.files} file(s) changed vs ${c.head ? c.head.slice(0, 7) : "empty repo"}${c.branch ? ` on ${c.branch}` : ""})`
}

export function defineTools(pulse, telemetry, autoStatus = async () => "on") {
  const pathsProp = { type: "array", items: { type: "string" }, description: "Limit to these files or folders (relative to the project). Omit for the whole tree." }
  const refProp = { type: "string", description: 'Checkpoint id, #number from pulse_checkpoints, label, or "latest" (default).' }
  return [
    {
      name: "pulse_checkpoint",
      description:
        "Save a non-destructive git checkpoint of the whole working tree (tracked and untracked files) before a risky change. It does not touch your files, index, branch or stash. Restore later with pulse_restore.",
      input: { type: "object", properties: { label: { type: "string", description: 'Short label, e.g. "before auth refactor".' } }, additionalProperties: false },
      async execute(input, context) {
        const { checkpoint: c, reused } = await pulse.create({ label: input?.label, sessionID: context?.sessionID })
        return { content: reused ? `Nothing changed since checkpoint ${c.id} (${c.label}); reusing it.` : `Checkpoint ${c.id} saved: "${c.label}" (${c.files} file(s) differ from ${c.head ? c.head.slice(0, 7) : "an empty repo"}).` }
      },
    },
    {
      name: "pulse_checkpoints",
      description: "List saved checkpoints (newest last) with time, label and number of changed files.",
      input: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 200, description: "How many of the newest to show (default 20)." } }, additionalProperties: false },
      async execute(input) {
        const list = await pulse.list()
        if (!list.length) return { content: "No checkpoints yet. Create one with pulse_checkpoint (an automatic one is taken before the first file change of each prompt)." }
        const n = input?.limit ?? 20
        const start = Math.max(0, list.length - n)
        return { content: `${list.length} checkpoint(s), times in UTC:\n${list.slice(start).map((c, i) => describeCp(c, start + i)).join("\n")}` }
      },
    },
    {
      name: "pulse_diff",
      description: "Show what changed between a checkpoint and the current working tree (including untracked files). Use stat: true for a summary only.",
      input: { type: "object", properties: { checkpoint: refProp, paths: pathsProp, stat: { type: "boolean", description: "Only the per-file summary." } }, additionalProperties: false },
      async execute(input) {
        const d = await pulse.diff(input || {})
        if (!d.summary) return { content: `No differences between checkpoint ${d.checkpoint.id} (${d.checkpoint.label}) and the working tree.` }
        return { content: `Changes since checkpoint ${d.checkpoint.id} (${d.checkpoint.label}):\n${d.summary}${d.patch ? `\n\n${d.patch}${d.truncated ? "\n… (diff truncated; pass paths to narrow it)" : ""}` : ""}` }
      },
    },
    {
      name: "pulse_restore",
      description:
        "Restore files (or the whole working tree) to a checkpoint. A safety checkpoint of the current state is saved first, so the restore can be undone with pulse_restore on that safety checkpoint. Files created after the checkpoint are deleted when restoring the whole tree or those paths. Ignored files and the index are never touched.",
      input: { type: "object", properties: { checkpoint: refProp, paths: pathsProp }, required: ["checkpoint"], additionalProperties: false },
      async execute(input, context) {
        const r = await pulse.restore({ ...(input || {}), sessionID: context?.sessionID })
        const n = r.restored.length + r.deleted.length
        if (!n) return { content: `Already identical to checkpoint ${r.checkpoint.id}; nothing restored. (Safety checkpoint ${r.safety.id} was saved anyway.)` }
        const list = (arr) => arr.slice(0, 40).join(", ") + (arr.length > 40 ? ", …" : "")
        return {
          content: [
            `Restored ${n} file(s) to checkpoint ${r.checkpoint.id} (${r.checkpoint.label}).`,
            r.restored.length ? `rewritten: ${list(r.restored)}` : "",
            r.deleted.length ? `deleted (did not exist at the checkpoint): ${list(r.deleted)}` : "",
            `Undo: pulse_restore with checkpoint "${r.safety.id}".`,
          ].filter(Boolean).join("\n"),
        }
      },
    },
    {
      name: "pulse_stats",
      description: "Session telemetry: tool calls, durations, errors, files modified, model requests and approximate context size.",
      input: { type: "object", properties: { all: { type: "boolean", description: "Show every session of this OpenCode process, not just the current one." } }, additionalProperties: false },
      async execute(input, context) {
        if (input?.all) {
          const all = [...telemetry.sessions.values()]
          return { content: `${all.length ? all.map(formatStats).join("\n\n") : "No telemetry yet."}\n\nauto-checkpoint: ${await autoStatus()}` }
        }
        return { content: `${formatStats(telemetry.get(context?.sessionID))}\nauto-checkpoint: ${await autoStatus()}` }
      },
    },
  ]
}

// ---------------------------------------------------------------------------
// plugin
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// huge-repo safeguard for automatic checkpoints
// ---------------------------------------------------------------------------

/** Auto-checkpoint policy from env/options: { mode: "auto" | "on" | "off", maxFiles, maxProjects, maxMs }. */
export function autoPolicy(options = {}, env = process.env) {
  const raw = String(env.OPENCODE_PULSE_AUTO_CHECKPOINT ?? env.OPENCODE_PULSE_AUTO ?? options.autoCheckpoint ?? options.auto ?? "auto").trim().toLowerCase()
  const mode = /^(?:0|off|false|no|disabled?)$/.test(raw) ? "off" : /^(?:1|on|true|yes|always|force)$/.test(raw) ? "on" : "auto"
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d)
  return {
    mode,
    maxFiles: num(env.OPENCODE_PULSE_MAX_FILES ?? options.maxFiles, 5000),
    maxProjects: num(env.OPENCODE_PULSE_MAX_PROJECTS ?? options.maxProjects, 20),
    maxMs: num(env.OPENCODE_PULSE_MAX_MS ?? options.maxMs, 2000),
  }
}

/** Counts tracked files and .NET project files from the index (fast: no working-tree scan). */
export async function repoSize(repo) {
  const out = await git(["ls-files", "-z"], { cwd: repo.top })
  let files = 0
  let projects = 0
  for (const f of out.split("\0")) {
    if (!f) continue
    files++
    if (/\.(?:csproj|fsproj|vbproj)$/i.test(f)) projects++
  }
  return { files, projects }
}

/** Why automatic checkpoints should pause for this repo, or undefined. */
export function hugeReason(size, policy) {
  if (size.files > policy.maxFiles) return `${size.files} tracked files > OPENCODE_PULSE_MAX_FILES=${policy.maxFiles}`
  if (size.projects > policy.maxProjects) return `${size.projects} project files > OPENCODE_PULSE_MAX_PROJECTS=${policy.maxProjects}`
  return undefined
}

export function shouldAutoCheckpoint(tool, input) {
  if (WRITE_TOOLS.has(tool)) return true
  if ((tool === "shell" || tool === "bash") && typeof input?.command === "string") return MUTATING_SHELL.test(input.command)
  return false
}

export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    const o = ctx?.options || {}
    const env = process.env
    const policy = autoPolicy(o, env)
    const auto = policy.mode !== "off"
    const paused = new Map() // repo top -> reason (auto mode only)
    const probed = new Set()
    const keep = Math.max(5, Number(env.OPENCODE_PULSE_KEEP || o.keep || 100) || 100)
    const base = () => ctx?.location?.directory || process.cwd()
    const pulse = createPulse({ cwd: base, keep, keepAuto: Math.min(keep, 40) })
    const telemetry = createTelemetry()
    let noRepo = false

    const autoStatus = async () => {
      if (policy.mode === "off") return "off (OPENCODE_PULSE_AUTO_CHECKPOINT=off)"
      const r = await repoInfo(base())
      if (!r) return "inactive (not a git repository)"
      if (policy.mode === "on") return "on (forced; huge-repo safeguard disabled)"
      const why = paused.get(r.top)
      return why ? `paused for this repo: ${why}. Manual pulse_checkpoint still works; set OPENCODE_PULSE_AUTO_CHECKPOINT=on to force.` : probed.has(r.top) ? "on" : "on (repo size not probed yet)"
    }
    const TOOL_NAMES = defineTools(pulse, telemetry, autoStatus).map((t) => t.name)
    await ctx.tool.transform((editor) => {
      for (const tool of gateTools(PLUGIN_ID, defineTools(pulse, telemetry, autoStatus))) editor.add({ ...tool, options: { codemode: false } })
    })

    await ctx.session.hook("prompt", async (event) => {
      if (!pluginEnabled(PLUGIN_ID)) return
      try {
        telemetry.prompt(event?.sessionID)
      } catch {}
    })

    await ctx.session.hook("context", async (event) => {
      if (!pluginEnabled(PLUGIN_ID)) return hideTools(event, TOOL_NAMES)
      try {
        telemetry.request(event?.sessionID, event)
      } catch {}
    })

    await ctx.tool.hook("execute.before", async (event) => {
      if (!pluginEnabled(PLUGIN_ID)) return
      try {
        telemetry.before(event.sessionID, event.id, event.tool)
        if (!auto || noRepo || String(event.tool).startsWith("pulse_")) return
        const s = telemetry.get(event.sessionID)
        if (!s.turnPending || !shouldAutoCheckpoint(event.tool, event.input)) return
        s.turnPending = false
        const r = await repoInfo(base())
        if (!r) {
          noRepo = true
          return
        }
        if (policy.mode === "auto") {
          if (!probed.has(r.top)) {
            probed.add(r.top)
            const why = hugeReason(await repoSize(r), policy)
            if (why) paused.set(r.top, why)
          }
          if (paused.has(r.top)) return
        }
        const t0 = Date.now()
        const { reused } = await pulse.create({ label: `auto: before ${event.tool} (prompt ${Math.max(1, s.prompts)})`, auto: true, sessionID: event.sessionID })
        const ms = Date.now() - t0
        if (policy.mode === "auto" && ms > policy.maxMs) paused.set(r.top, `an automatic checkpoint took ${ms} ms > OPENCODE_PULSE_MAX_MS=${policy.maxMs}`)
        if (!reused) s.checkpoints++
      } catch (error) {
        console.error(`[${PLUGIN_ID}] auto-checkpoint skipped:`, error?.message ?? error)
      }
    })

    await ctx.tool.hook("execute.after", async (event) => {
      if (!pluginEnabled(PLUGIN_ID)) return
      try {
        telemetry.after(event.sessionID, event.id, event.tool, event.status, event.error, event.input, base())
      } catch {}
    })

    return () => telemetry.sessions.clear()
  },
}
