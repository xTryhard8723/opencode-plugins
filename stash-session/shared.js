// opencode-stash-session shared code: park records on disk, git stash helpers, todo-tracker state copy/restore.
// Used by server.js (tools session_park / session_resume / session_parked_list / session_park_discard, hint) and
// tui.js (/park, /resume dialog). Zero dependencies; git is always run with execFile (argv, never through a shell).
//
// Safety rules implemented here:
//   - never write over an existing file: park records are created with flag "wx" (fails if the file exists);
//     only this plugin's own record is updated later (status), via write-to-temp + rename
//   - git stash is applied with `git stash apply <sha>` and dropped only after a clean apply; on conflicts the stash
//     entry stays and the record is marked "conflict"
//   - before applying: the working tree must be clean (unless force), untracked files of the stash must not exist
//     yet (git would otherwise apply the tracked half and fail on the untracked half), no unmerged paths
//   - parking refuses during a merge / rebase / cherry-pick / revert, or with unmerged paths
//   - todos are merged into the target session (tasks with the same text are skipped), never replaced

import { execFile } from "node:child_process"
import { readFileSync, writeFileSync, renameSync, mkdirSync, readdirSync, existsSync, lstatSync } from "node:fs"
import path from "node:path"
import os from "node:os"

export const PLUGIN_ID = "stash-session"
export const STASH_PREFIX = "opencode-park:"
export const ACTIVE = new Set(["parked", "conflict"])

// ---------------------------------------------------------------------------
// paths
// ---------------------------------------------------------------------------

const dataBase = (env) => (env.XDG_DATA_HOME ? env.XDG_DATA_HOME : path.join(os.homedir(), ".local", "share"))

/** Folder with one <id>.json per parked item. OPENCODE_PARK_DIR overrides. */
export function parkDir(env = process.env) {
  if (env.OPENCODE_PARK_DIR) return path.resolve(env.OPENCODE_PARK_DIR)
  return path.join(dataBase(env), "opencode", "stash-session")
}

export function recordPath(id, env = process.env) {
  return path.join(parkDir(env), `${String(id).replace(/[^A-Za-z0-9_.-]/g, "_")}.json`)
}

/** Same rules as todo-tracker/shared.js dataDir() / stateFile() (kept in sync on purpose; plugins install separately). */
export function todoDataDir(env = process.env) {
  if (env.OPENCODE_TODO_DIR) return path.resolve(env.OPENCODE_TODO_DIR)
  return path.join(dataBase(env), "opencode", "todo-tracker")
}
export function todoStateFile(sessionID, env = process.env) {
  const safe = String(sessionID || "default").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 120)
  return path.join(todoDataDir(env), `${safe}.json`)
}

export function samePath(a, b, platform = process.platform) {
  if (!a || !b) return false
  const P = platform === "win32" ? path.win32 : path
  const norm = (p) => {
    let r = P.resolve(String(p)).replace(/[\\/]+$/, "")
    if (platform === "win32" || platform === "darwin") r = r.toLowerCase()
    return r
  }
  return norm(a) === norm(b)
}

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

export const clip = (s, n) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim()
  return t.length > n ? t.slice(0, n - 1) + "…" : t
}

export function newId(now = new Date()) {
  const p = (n) => String(n).padStart(2, "0")
  return `p${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}-${Math.random().toString(36).slice(2, 6)}`
}

export function ago(iso, now = Date.now()) {
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return ""
  const s = Math.max(0, Math.round((now - t) / 1000))
  if (s < 60) return "just now"
  if (s < 3600) return `${Math.round(s / 60)} min ago`
  if (s < 86400) return `${Math.round(s / 3600)} h ago`
  return `${Math.round(s / 86400)} d ago`
}

/** Writes JSON to a NEW file; throws EEXIST instead of replacing anything. */
function createJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n", { flag: "wx" })
}

/** Atomic rewrite (temp file + rename), for this plugin's own records and todo-tracker state only. */
function replaceJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { flag: "wx" })
  renameSync(tmp, file)
}

// ---------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------

/** Runs git with argv (no shell). Resolves { code, stdout, stderr }; code -1 when git could not start. */
export function git(args, cwd, { gitBin = process.env.OPENCODE_PARK_GIT || "git", timeout = 120_000 } = {}) {
  return new Promise((resolve) => {
    execFile(
      gitBin,
      ["-c", "core.quotepath=off", ...args],
      {
        cwd,
        timeout,
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", LANGUAGE: "en", GIT_OPTIONAL_LOCKS: "0" },
      },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : -1) : 0
        resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") || (code === -1 ? String(error?.message ?? error) : "") })
      },
    )
  })
}

const out = (r) => r.stdout.replace(/\r?\n$/, "")
const gitErr = (r) => clip(r.stderr || r.stdout || `git exited with ${r.code}`, 600)

/** { root, branch, head, detached, unborn } or { error } (not a repo, git missing, directory missing). */
export async function repoInfo(dir, opts) {
  if (!dir || !existsSync(dir)) return { error: `directory does not exist: ${dir}` }
  const top = await git(["rev-parse", "--show-toplevel"], dir, opts)
  if (top.code === -1) return { error: `git is not available (${clip(top.stderr, 200)})`, noGit: true }
  if (top.code !== 0) return { error: "not a git repository", notRepo: true }
  const root = path.resolve(out(top))
  const head = await git(["rev-parse", "--verify", "-q", "HEAD"], root, opts)
  const sym = await git(["symbolic-ref", "-q", "--short", "HEAD"], root, opts)
  const branch = sym.code === 0 ? out(sym) : ""
  return { root, branch, head: head.code === 0 ? out(head) : "", detached: sym.code !== 0, unborn: head.code !== 0 }
}

/** Parses `git status --porcelain=v1 -z`. */
export function parseStatus(text) {
  const parts = String(text).split("\0")
  const res = { tracked: [], untracked: [], unmerged: [] }
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i]
    if (e.length < 4) continue
    const xy = e.slice(0, 2)
    const file = e.slice(3)
    if (xy === "??") res.untracked.push(file)
    else if (xy === "!!") continue
    else if (/U/.test(xy) || xy === "AA" || xy === "DD") res.unmerged.push(file)
    else res.tracked.push(file)
    if (xy[0] === "R" || xy[0] === "C") i++ // rename/copy: next entry is the source path
  }
  return res
}

export async function workingChanges(root, opts) {
  const r = await git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], root, opts)
  if (r.code !== 0) throw new Error(`git status failed: ${gitErr(r)}`)
  const s = parseStatus(r.stdout)
  return { ...s, dirty: s.tracked.length + s.untracked.length + s.unmerged.length > 0 }
}

/** Name of an operation in progress (merge, rebase, ...) or "". */
export async function operationInProgress(root, opts) {
  for (const [name, p] of [["merge", "MERGE_HEAD"], ["rebase", "rebase-merge"], ["rebase", "rebase-apply"], ["cherry-pick", "CHERRY_PICK_HEAD"], ["revert", "REVERT_HEAD"]]) {
    const r = await git(["rev-parse", "--git-path", p], root, opts)
    if (r.code === 0 && existsSync(path.resolve(root, out(r)))) return name
  }
  return ""
}

/** [{ sha, ref, subject }] of `git stash list`. */
export async function stashList(root, opts) {
  const r = await git(["stash", "list", "--format=%H%x09%gd%x09%gs"], root, opts)
  if (r.code !== 0) return []
  return out(r)
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => {
      const [sha, ref, ...rest] = l.split("\t")
      return { sha, ref, subject: rest.join("\t") }
    })
}

/** Files recorded in a stash commit: { tracked: [...], untracked: [...] }. */
export async function stashFiles(root, sha, opts) {
  const t = await git(["diff", "--name-only", "-z", `${sha}^1`, sha], root, opts)
  const tracked = t.code === 0 ? t.stdout.split("\0").filter(Boolean) : []
  const has3 = await git(["rev-parse", "--verify", "-q", `${sha}^3`], root, opts)
  let untracked = []
  if (has3.code === 0) {
    const u = await git(["ls-tree", "-r", "-z", "--name-only", `${sha}^3`], root, opts)
    if (u.code === 0) untracked = u.stdout.split("\0").filter(Boolean)
  }
  return { tracked, untracked }
}

async function branchExists(root, branch, opts) {
  return (await git(["show-ref", "--verify", "-q", `refs/heads/${branch}`], root, opts)).code === 0
}

// ---------------------------------------------------------------------------
// todo-tracker state
// ---------------------------------------------------------------------------

/** Plan items of a session's todo-tracker state (code-noticed TODO/FIXME items are left out), or null. */
export function readTodos(sessionID, env = process.env) {
  if (!sessionID) return null
  const file = todoStateFile(sessionID, env)
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"))
    const items = (Array.isArray(raw?.items) ? raw.items : []).filter((x) => x && typeof x.content === "string" && x.source !== "code")
    if (!items.length) return null
    return { sessionID: String(sessionID), seq: Number(raw.seq) || 0, items: items.map((x) => ({ ...x })) }
  } catch {
    return null
  }
}

/**
 * Merges parked tasks into a session's todo-tracker state. Tasks whose text is already there are skipped; new ones
 * get the next free T-ids. Nothing existing is changed or removed. Returns { added, skipped, file }.
 */
export function restoreTodos(targetSessionID, todos, env = process.env) {
  const file = todoStateFile(targetSessionID, env)
  const items = Array.isArray(todos?.items) ? todos.items : []
  if (!targetSessionID || !items.length) return { added: 0, skipped: 0, file }
  let state = { version: 1, sessionID: String(targetSessionID), updatedAt: "", seq: 0, items: [] }
  if (existsSync(file)) {
    const raw = JSON.parse(readFileSync(file, "utf8")) // a corrupt file throws: better than replacing it
    if (!raw || !Array.isArray(raw.items)) throw new Error(`unexpected todo-tracker state in ${file}; left untouched`)
    state = { ...state, ...raw }
  }
  const have = new Set(state.items.map((x) => String(x.content).trim().toLowerCase()))
  const ids = new Set(state.items.map((x) => x.id))
  let seq = Math.max(Number(state.seq) || 0, ...state.items.map((x) => Number(/^T(\d+)$/.exec(x.id)?.[1] || 0)))
  let added = 0
  let skipped = 0
  const plan = state.items.filter((x) => x.source !== "code")
  const code = state.items.filter((x) => x.source === "code")
  for (const it of items) {
    const key = String(it.content).trim().toLowerCase()
    if (!key || have.has(key)) {
      skipped++
      continue
    }
    have.add(key)
    let id = typeof it.id === "string" && /^T\d+$/.test(it.id) && !ids.has(it.id) ? it.id : ""
    if (!id) id = `T${++seq}`
    seq = Math.max(seq, Number(id.slice(1)))
    ids.add(id)
    const { source, ...rest } = it
    plan.push({ ...rest, id })
    added++
  }
  if (!added) return { added, skipped, file }
  state.items = [...plan, ...code]
  state.seq = seq
  state.updatedAt = new Date().toISOString()
  replaceJson(file, state)
  return { added, skipped, file }
}

const TODO_ICON = { done: "✓", in_progress: "▶", pending: "○", cancelled: "✗" }

/** A short automatic "what was being done" line from the task list. */
export function autoNote(todos, title = "") {
  const items = todos?.items || []
  const active = items.filter((x) => x.status === "in_progress").map((x) => x.content)
  const pending = items.filter((x) => !x.status || x.status === "pending").map((x) => x.content)
  const done = items.filter((x) => x.status === "done").length
  const parts = []
  if (active.length) parts.push(`Working on: ${active.slice(0, 2).join("; ")}`)
  if (pending.length) parts.push(`next: ${pending.slice(0, 2).join("; ")}${pending.length > 2 ? ` (+${pending.length - 2})` : ""}`)
  if (items.length) parts.push(`${done}/${items.length} tasks done`)
  if (!parts.length && title) parts.push(`Session: ${title}`)
  return clip(parts.join(" · "), 300)
}

// ---------------------------------------------------------------------------
// records
// ---------------------------------------------------------------------------

export function loadRecord(id, env = process.env) {
  try {
    const r = JSON.parse(readFileSync(recordPath(id, env), "utf8"))
    return r && r.id ? r : undefined
  } catch {
    return undefined
  }
}

function saveRecord(rec, env) {
  rec.updatedAt = new Date().toISOString()
  replaceJson(recordPath(rec.id, env), rec)
  return rec
}

/** Parked items, newest first. all=false: only "parked" and "conflict". */
export function listParked({ env = process.env, all = false } = {}) {
  let names = []
  try {
    names = readdirSync(parkDir(env)).filter((f) => f.endsWith(".json"))
  } catch {
    return []
  }
  const list = []
  for (const f of names) {
    try {
      const r = JSON.parse(readFileSync(path.join(parkDir(env), f), "utf8"))
      if (r && r.id && (all || ACTIVE.has(r.status))) list.push(r)
    } catch {}
  }
  return list.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
}

/** Finds an active parked item by id, 1-based position in listParked(), or name (exact, then substring). */
export function findParked(ref, { env = process.env, all = false } = {}) {
  const list = listParked({ env, all })
  const r = String(ref ?? "").trim()
  if (!r) return list[0]
  const byId = list.find((x) => x.id === r)
  if (byId) return byId
  const n = /^#?(\d{1,3})$/.exec(r)
  if (n) return list[Number(n[1]) - 1]
  const low = r.toLowerCase()
  return list.find((x) => String(x.name).toLowerCase() === low) || list.find((x) => String(x.name).toLowerCase().includes(low))
}

// ---------------------------------------------------------------------------
// park
// ---------------------------------------------------------------------------

/**
 * Parks the current work: git stash (incl. untracked) + copy of the session's tasks + note.
 * Returns { record, message }. Throws (with nothing changed) when parking would be unsafe.
 */
export async function park({ dir, sessionID, sessionTitle = "", name, note, env = process.env, gitOpts, now = new Date() } = {}) {
  const id = newId(now)
  const todos = readTodos(sessionID, env)
  const repo = await repoInfo(dir, gitOpts)
  const label = clip(name || sessionTitle || repo.branch || "parked work", 80) || "parked work"
  const record = {
    version: 1,
    id,
    name: label,
    note: clip(note ?? "", 500) || autoNote(todos, sessionTitle),
    status: "parked",
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    sessionID: sessionID ? String(sessionID) : "",
    sessionTitle: clip(sessionTitle, 120),
    directory: dir ? path.resolve(dir) : "",
    git: null,
    gitNote: "",
    todos,
  }
  const notes = []
  if (repo.error) {
    record.gitNote = repo.error
    notes.push(`No git stash: ${repo.error}.`)
  } else {
    record.git = { root: repo.root, branch: repo.branch, head: repo.head, detached: repo.detached, stash: null }
    if (repo.unborn) {
      record.gitNote = "the repository has no commit yet, git cannot stash"
      notes.push("No git stash: the repository has no commit yet (git cannot stash before the first commit). Your files were left as they are.")
    } else {
      const op = await operationInProgress(repo.root, gitOpts)
      if (op) throw new Error(`A git ${op} is in progress in ${repo.root}. Finish or abort it first; nothing was parked.`)
      const ch = await workingChanges(repo.root, gitOpts)
      if (ch.unmerged.length) throw new Error(`Unmerged files (resolve conflicts first; nothing was parked): ${ch.unmerged.slice(0, 10).join(", ")}`)
      if (!ch.dirty) {
        record.gitNote = "nothing to stash (working tree clean)"
        notes.push("Working tree was clean: nothing to stash, only the branch, tasks and note were saved.")
      } else {
        const message = `${STASH_PREFIX} ${label} [${id}]`
        const r = await git(["stash", "push", "--include-untracked", "-m", message], repo.root, gitOpts)
        if (r.code !== 0) throw new Error(`git stash failed, nothing was parked: ${gitErr(r)}`)
        const top = (await stashList(repo.root, gitOpts))[0]
        if (!top || !top.subject.includes(`[${id}]`)) {
          if (/No local changes to save/i.test(r.stdout + r.stderr)) {
            record.gitNote = "nothing to stash"
            notes.push("git found nothing to stash.")
          } else throw new Error(`git stash reported success but the new entry was not found; check \`git stash list\`. Output: ${gitErr(r)}`)
        } else {
          record.git.stash = { sha: top.sha, message, tracked: ch.tracked.length, untracked: ch.untracked.length, files: [...ch.tracked, ...ch.untracked].slice(0, 50) }
          notes.push(`Stashed ${ch.tracked.length} changed and ${ch.untracked.length} untracked file(s) as ${top.ref} ("${message}"); the working tree is now clean.`)
        }
      }
    }
  }
  try {
    createJson(recordPath(id, env), record)
  } catch (e) {
    throw new Error(`Could not save the park record (${e?.message ?? e}).${record.git?.stash ? ` Your changes are safe in git stash "${record.git.stash.message}".` : ""}`)
  }
  if (todos) notes.push(`Saved ${todos.items.length} task(s).`)
  const where = record.git ? ` on ${record.git.detached ? `detached ${record.git.head.slice(0, 8)}` : `branch ${record.git.branch}`}` : ""
  return { record, message: `Parked "${label}"${where} (id ${id}). ${notes.join(" ")}` }
}

// ---------------------------------------------------------------------------
// resume
// ---------------------------------------------------------------------------

/**
 * Looks at what resuming would need, without changing anything.
 * { ok, code?, reason?, repo, current, switchNeeded, branchMissing, changes, collisions, files }
 * code: "repo-missing" | "stash-missing" | "unmerged" | "dirty" | "collision" | "branch-missing" | "busy"
 */
export async function planResume(record, { branch = "original", force = false, gitOpts } = {}) {
  const res = { ok: true, switchNeeded: false, branchMissing: false, collisions: [], files: { tracked: [], untracked: [] } }
  const g = record?.git
  if (!g || !g.stash) return res
  const repo = await repoInfo(g.root, gitOpts)
  if (repo.error) return { ...res, ok: false, code: "repo-missing", reason: `The repository ${g.root} is not available (${repo.error}).` }
  res.current = repo
  const exists = await git(["cat-file", "-e", `${g.stash.sha}^{commit}`], repo.root, gitOpts)
  if (exists.code !== 0) return { ...res, ok: false, code: "stash-missing", reason: `The stash commit ${g.stash.sha.slice(0, 10)} no longer exists in ${repo.root} (dropped and garbage-collected?).` }
  const op = await operationInProgress(repo.root, gitOpts)
  if (op) return { ...res, ok: false, code: "busy", reason: `A git ${op} is in progress in ${repo.root}; finish or abort it first.` }
  const ch = await workingChanges(repo.root, gitOpts)
  res.changes = ch
  if (ch.unmerged.length) return { ...res, ok: false, code: "unmerged", reason: `Unmerged files, resolve them first: ${ch.unmerged.slice(0, 10).join(", ")}` }
  res.files = await stashFiles(repo.root, g.stash.sha, gitOpts)
  const onOriginal = g.detached ? repo.detached && repo.head === g.head : !repo.detached && repo.branch === g.branch
  res.switchNeeded = branch === "original" && !onOriginal
  if (res.switchNeeded && !g.detached && !(await branchExists(repo.root, g.branch, gitOpts))) {
    return { ...res, ok: false, code: "branch-missing", branchMissing: true, reason: `Branch ${g.branch} no longer exists. Resume on the current branch (${repo.detached ? "detached HEAD" : repo.branch}) instead.` }
  }
  if (ch.dirty && (res.switchNeeded || !force)) {
    const n = ch.tracked.length + ch.untracked.length
    return { ...res, ok: false, code: "dirty", reason: `The working tree has ${n} uncommitted change(s)${res.switchNeeded ? ` and the branch must switch to ${g.detached ? g.head.slice(0, 8) : g.branch}` : ""}. Park or commit them first${res.switchNeeded ? "" : " (or force to apply on top of them)"}.` }
  }
  res.collisions = res.files.untracked.filter((f) => {
    try {
      lstatSync(path.join(repo.root, f))
      return true
    } catch {
      return false
    }
  })
  if (res.collisions.length) return { ...res, ok: false, code: "collision", reason: `These untracked files from the stash already exist and would block the restore: ${res.collisions.slice(0, 10).join(", ")}. Move them away first.` }
  return res
}

/**
 * Resumes a parked item. Options:
 *   branch    "original" (default: switch back to the parked branch) | "current" (apply where you are)
 *   force     apply on top of uncommitted changes (only with branch "current" or when already on the branch)
 *   parkFirst park the current uncommitted changes first (as "auto: before resume ..."), then resume
 *   todos     restore tasks (default true) into `sessionID` (the session that continues the work)
 * Returns { ok, status, message, record, code? }. Never drops a stash that did not apply cleanly.
 */
export async function resume(ref, { sessionID, branch = "original", force = false, parkFirst = false, todos = true, dir, env = process.env, gitOpts } = {}) {
  const record = typeof ref === "object" && ref ? ref : findParked(ref, { env })
  if (!record) return { ok: false, code: "not-found", message: `No parked item "${ref ?? ""}". Use session_parked_list.` }
  if (!ACTIVE.has(record.status)) return { ok: false, code: "not-active", message: `"${record.name}" is already ${record.status}.`, record }
  const lines = []
  const g = record.git

  // second call after a conflicting apply: conflicts resolved -> drop the stash and finish
  if (record.status === "conflict" && g?.stash) {
    const repo = await repoInfo(g.root, gitOpts)
    if (repo.error) return { ok: false, code: "repo-missing", message: `The repository ${g.root} is not available (${repo.error}).`, record }
    const ch = await workingChanges(repo.root, gitOpts)
    if (ch.unmerged.length) return { ok: false, code: "unmerged", message: `Still unmerged, resolve these first (stash kept): ${ch.unmerged.join(", ")}`, record }
    lines.push(await dropStash(repo.root, g.stash, gitOpts))
  } else if (g?.stash) {
    let plan = await planResume(record, { branch, force, gitOpts })
    if (!plan.ok && plan.code === "dirty" && parkFirst) {
      const pre = await park({ dir: g.root, sessionID, name: `auto: before resume ${record.name}`, note: `Uncommitted changes that were in the way when resuming "${record.name}".`, env, gitOpts })
      lines.push(pre.message)
      plan = await planResume(record, { branch, force, gitOpts })
    }
    if (!plan.ok) return { ok: false, code: plan.code, message: [...lines, plan.reason, "Nothing was changed; the stash is kept."].join("\n"), record, plan }
    const root = plan.current.root
    if (plan.switchNeeded) {
      const sw = g.detached ? await git(["checkout", "--detach", g.head], root, gitOpts) : await git(["checkout", g.branch], root, gitOpts)
      if (sw.code !== 0) return { ok: false, code: "switch-failed", message: [...lines, `Could not switch to ${g.detached ? g.head.slice(0, 8) : g.branch}: ${gitErr(sw)}`, "The stash is kept."].join("\n"), record }
      lines.push(`Switched to ${g.detached ? `detached ${g.head.slice(0, 8)}` : `branch ${g.branch}`}.`)
    } else if (!g.detached && plan.current.branch !== g.branch) {
      lines.push(`Applying on ${plan.current.detached ? "detached HEAD" : `branch ${plan.current.branch}`} (parked on ${g.branch}).`)
    }
    const ap = await git(["stash", "apply", g.stash.sha], root, gitOpts)
    if (ap.code === 0) {
      lines.push(`Restored ${plan.files.tracked.length} changed and ${plan.files.untracked.length} untracked file(s).`)
      lines.push(await dropStash(root, g.stash, gitOpts))
    } else {
      const ch = await workingChanges(root, gitOpts).catch(() => ({ unmerged: [] }))
      if (ch.unmerged.length) {
        record.status = "conflict"
        record.conflictAt = new Date().toISOString()
        saveRecord(record, env)
        return {
          ok: false,
          code: "conflict",
          status: "conflict",
          record,
          message: [...lines, `Applied with conflicts in: ${ch.unmerged.join(", ")}.`, `The stash is KEPT ("${g.stash.message}"). Resolve the conflicts (and git add the files), then resume "${record.name}" again to finish (drops the stash and restores the tasks).`].join("\n"),
        }
      }
      return { ok: false, code: "apply-failed", record, message: [...lines, `git stash apply failed: ${gitErr(ap)}`, `The stash is kept ("${g.stash.message}"). Check \`git status\`.`].join("\n") }
    }
  } else if (g && !g.stash) {
    const cur = await repoInfo(g.root, gitOpts)
    if (!cur.error && !g.detached && cur.branch !== g.branch) lines.push(`Note: this item was parked on branch ${g.branch} (no file changes were stashed); you are on ${cur.branch || "detached HEAD"}. Not switching.`)
  }

  if (todos && record.todos?.items?.length) {
    const target = sessionID || record.sessionID
    try {
      const t = restoreTodos(target, record.todos, env)
      lines.push(t.added ? `Restored ${t.added} task(s)${t.skipped ? ` (${t.skipped} already there)` : ""}.` : `Tasks already present (${t.skipped}).`)
      record.todosRestoredTo = target
    } catch (e) {
      lines.push(`Tasks were not restored: ${e?.message ?? e}`)
    }
  }
  record.status = "resumed"
  record.resumedAt = new Date().toISOString()
  record.resumedInSession = sessionID || ""
  saveRecord(record, env)
  if (record.note) lines.push(`Note: ${record.note}`)
  return { ok: true, status: "resumed", record, message: [`Resumed "${record.name}".`, ...lines].join("\n") }
}

async function dropStash(root, stash, gitOpts) {
  const entry = (await stashList(root, gitOpts)).find((x) => x.sha === stash.sha)
  if (!entry) return "The stash entry was already gone from `git stash list`."
  const r = await git(["stash", "drop", entry.ref], root, gitOpts)
  return r.code === 0 ? `Dropped the stash entry (${entry.ref}).` : `Could not drop ${entry.ref} (kept): ${gitErr(r)}`
}

/** Removes an item from the list but KEEPS its git stash entry (nothing is lost). */
export function discard(ref, { env = process.env } = {}) {
  const record = typeof ref === "object" && ref ? ref : findParked(ref, { env })
  if (!record) return { ok: false, message: `No parked item "${ref ?? ""}".` }
  record.status = "discarded"
  record.discardedAt = new Date().toISOString()
  saveRecord(record, env)
  const keep = record.git?.stash ? ` Its git stash is kept: "${record.git.stash.message}" (see \`git stash list\`; \`git stash apply <stash@{n}>\` brings it back).` : ""
  return { ok: true, record, message: `Removed "${record.name}" from the parked list.${keep}` }
}

// ---------------------------------------------------------------------------
// rendering
// ---------------------------------------------------------------------------

export function describe(rec, { now = Date.now() } = {}) {
  const g = rec.git
  const where = g ? (g.detached ? `detached ${String(g.head).slice(0, 8)}` : g.branch) : "no git"
  const files = g?.stash ? `${g.stash.tracked + g.stash.untracked} file(s)` : g ? "no file changes" : ""
  const tasks = rec.todos?.items?.length ? `${rec.todos.items.length} task(s)` : ""
  return [where, files, tasks, ago(rec.createdAt, now), rec.status === "conflict" ? "CONFLICT: resolve, then resume again" : ""].filter(Boolean).join(" · ")
}

export function renderList(list, { now = Date.now(), dir } = {}) {
  if (!list.length) return "Nothing is parked. Use /park [name] or session_park."
  const lines = [`Parked (${list.length}, newest first):`]
  list.forEach((r, i) => {
    const here = dir && r.git?.root && samePath(r.git.root, dir) ? " (this repo)" : ""
    lines.push(`${i + 1}. "${r.name}" [${r.id}]${here} - ${describe(r, { now })}`)
    if (r.note) lines.push(`   note: ${r.note}`)
    if (r.git?.root && !here) lines.push(`   repo: ${r.git.root}`)
    if (r.sessionID) lines.push(`   session: ${r.sessionTitle ? `${r.sessionTitle} ` : ""}(${r.sessionID})`)
    for (const t of (r.todos?.items || []).slice(0, 6)) lines.push(`   ${TODO_ICON[t.status] || "○"} ${t.content}`)
  })
  return lines.join("\n")
}

/** One compact block for the model while something is parked for this directory / session, or "". */
export function hint(list, { dir, sessionID } = {}) {
  const mine = list.filter((r) => (r.sessionID && r.sessionID === sessionID) || (dir && ((r.git?.root && samePath(r.git.root, dir)) || samePath(r.directory, dir))))
  if (!mine.length) return ""
  const shown = mine.slice(0, 3).map((r) => `"${r.name}" (${describe(r)})`)
  return `<stash-session parked="${mine.length}">Parked work in this project: ${shown.join("; ")}${mine.length > 3 ? "; …" : ""}. Mention it if the user asks what was left; resume it (session_resume) only when the user asks.</stash-session>`
}

/** Plugin-manager soft toggle, read on the TUI side (same file as the server snippet). */
export function stashEnabled(env = process.env) {
  const file = env.OPENCODE_PLUGINS_STATE
    ? path.resolve(env.OPENCODE_PLUGINS_STATE)
    : path.join(env.OPENCODE_CONFIG_DIR ? path.resolve(env.OPENCODE_CONFIG_DIR) : env.XDG_CONFIG_HOME ? path.join(env.XDG_CONFIG_HOME, "opencode") : path.join(os.homedir(), ".config", "opencode"), "plugins-state.json")
  try {
    const list = JSON.parse(readFileSync(file, "utf8")).disabled
    return !(Array.isArray(list) && list.includes(PLUGIN_ID))
  } catch {
    return true
  }
}

