// opencode-stash-session (TUI side): /park and /resume.
//
//   /park [name]     or ctrl+p -> "Park work"
//                  asks for a short note (prefilled from the task list), then stashes all uncommitted changes incl.
//                  untracked files, saves the session's tasks, branch and note. Esc in the note dialog cancels.
//   /resume [name]   or ctrl+p -> "Resume parked work"
//                  picker of parked items (enter = resume, ctrl+x = remove from list but keep the git stash).
//                  Resuming: if the working tree is dirty you choose "park current changes first" or cancel; if you
//                  are on another branch you choose "switch to <branch>" or "apply here"; then files and tasks are
//                  restored and, if the item came from another session, you can jump to that session.
//
// Note: in OpenCode 2.4.2 the built-in /sessions command has the alias "resume" too, so the slash popup lists both.
// Typing "/resume" (with or without a name) and pressing enter runs this plugin's command: the 2.4.2 prompt checks
// commands declared with slash.arguments first. Picking the built-in "/sessions" row in the popup opens the session list.
//
// TUI contract used (from @opencode/plugin/tui 2.4.2 types, slash parsing checked in the 2.4.2 binary):
//   ctx.keymap.layer(() => ({ commands: [{ id, title, palette, slash: { name, arguments: true }, run(input) }] }))
//     with arguments: true the prompt "/park my name" calls run("my name"); palette calls run() with no input
//   ctx.ui.dialog.prompt / select / confirm / alert, ctx.ui.toast.show
//   ctx.ui.router.current() -> { type: "session", sessionID },  ctx.ui.router.navigate({ type: "session", sessionID })
//   ctx.data.session.get(id) -> SessionInfo { title, location.directory },  ctx.client.session.get({ sessionID })
//   ctx.data.location.default() -> { directory }
// git runs in the TUI process (child_process.execFile, no shell), so the TUI must run on the machine with the repo.

import { park, resume, discard, listParked, planResume, describe, readTodos, autoNote, stashEnabled, samePath } from "./shared.js"

/** Picker rows for parked items (exported for tests). */
export function pickerOptions(list, { dir, now = Date.now() } = {}) {
  return list.map((r) => ({
    value: r.id,
    title: `${r.status === "conflict" ? "⚠ " : ""}${r.name}`,
    description: r.note || undefined,
    footer: describe(r, { now }),
    category: dir && r.git?.root && samePath(r.git.root, dir) ? "This project" : r.git?.root ? `Other: ${r.git.root}` : "No git",
  }))
}

export function createStash(ctx, { env = process.env, gitOpts } = {}) {
  const toast = (message, variant = "info", duration = 5000) => ctx.ui.toast.show({ variant, title: "Stash session", message, duration })
  const alert = async (title, message) => {
    try {
      return await ctx.ui.dialog.alert({ title, message })
    } catch {
      toast(message, "error", 15000)
    }
  }
  const currentSession = () => {
    try {
      const r = ctx.ui.router.current()
      return r?.type === "session" ? r.sessionID : undefined
    } catch {
      return undefined
    }
  }
  const sessionInfo = (id) => {
    try {
      return id ? ctx.data?.session?.get?.(id) : undefined
    } catch {
      return undefined
    }
  }
  const directory = (sessionID) => {
    const info = sessionInfo(sessionID)
    if (info?.location?.directory) return info.location.directory
    if (ctx.location?.directory) return ctx.location.directory
    try {
      const d = ctx.data?.location?.default?.()?.directory
      if (d) return d
    } catch {}
    return process.cwd()
  }
  const sessionExists = async (id) => {
    if (sessionInfo(id)) return true
    try {
      return Boolean(await ctx.client?.session?.get?.({ sessionID: id }))
    } catch {
      return false
    }
  }

  async function parkCmd(input) {
    const sessionID = currentSession()
    const info = sessionInfo(sessionID)
    const name = String(input ?? "").trim()
    const note = await ctx.ui.dialog.prompt({
      title: `Park${name ? ` "${name}"` : " work"}`,
      description: "Stashes all uncommitted changes (incl. untracked files) and saves this session's tasks. Short note: what were you doing, what is next?",
      placeholder: "e.g. login form done, API call still missing",
      value: autoNote(readTodos(sessionID, env), info?.title || ""),
    })
    if (note === undefined) {
      toast("Park cancelled", "info", 2500)
      return
    }
    try {
      const r = await park({ dir: directory(sessionID), sessionID, sessionTitle: info?.title || "", name, note, env, gitOpts })
      toast(`${r.message} /resume to come back.`, "success", 9000)
      return r
    } catch (e) {
      await alert("Not parked", String(e?.message ?? e))
    }
  }

  async function choose(title, options) {
    return ctx.ui.dialog.select({ title, options, current: options[0]?.value })
  }

  async function resumeOne(rec) {
    const sessionID = currentSession()
    const opts = { sessionID, env, gitOpts, branch: "original" }
    if (rec.status !== "conflict" && rec.git?.stash) {
      let plan = await planResume(rec, opts)
      if (!plan.ok && plan.code === "branch-missing") {
        const c = await choose(`Branch ${rec.git.branch} is gone`, [
          { value: "current", title: `Apply on the current branch (${plan.current?.branch || "detached HEAD"})` },
          { value: "cancel", title: "Cancel" },
        ])
        if (c !== "current") return
        opts.branch = "current"
        plan = await planResume(rec, opts)
      }
      if (plan.ok && plan.switchNeeded) {
        const c = await choose(`"${rec.name}" was parked on ${rec.git.detached ? rec.git.head.slice(0, 8) : rec.git.branch}`, [
          { value: "original", title: `Switch to ${rec.git.detached ? `commit ${rec.git.head.slice(0, 8)}` : rec.git.branch} and restore (recommended)` },
          { value: "current", title: `Apply here on ${plan.current?.detached ? "detached HEAD" : plan.current?.branch}` },
          { value: "cancel", title: "Cancel" },
        ])
        if (!c || c === "cancel") return
        opts.branch = c
      }
      if (!plan.ok && plan.code === "dirty") {
        const c = await choose("You have uncommitted changes", [
          { value: "parkFirst", title: `Park the current changes first, then ${plan.switchNeeded ? `switch to ${rec.git.detached ? rec.git.head.slice(0, 8) : rec.git.branch} and ` : ""}resume (recommended)`, description: plan.reason },
          ...(plan.switchNeeded ? [{ value: "current", title: "Apply on top of them, here on the current branch", description: "Conflicts are possible; the stash is kept if they happen" }] : [{ value: "force", title: "Apply on top of them", description: "Conflicts are possible; the stash is kept if they happen" }]),
          { value: "cancel", title: "Cancel" },
        ])
        if (!c || c === "cancel") return
        if (c === "parkFirst") opts.parkFirst = true
        else {
          opts.force = true
          if (c === "current") opts.branch = "current"
        }
      } else if (!plan.ok && plan.code !== "branch-missing") {
        return alert("Cannot resume yet", `${plan.reason}\nNothing was changed.`)
      }
    }
    // where does the work continue? (tasks are restored into that session)
    let jump = false
    if (rec.sessionID && rec.sessionID !== sessionID && (await sessionExists(rec.sessionID))) {
      const c = await choose(`"${rec.name}" was parked in another session`, [
        { value: "original", title: `Continue in the original session${rec.sessionTitle ? ` "${rec.sessionTitle}"` : ""} (recommended)`, description: "Tasks go back there and the TUI switches to it" },
        { value: "here", title: sessionID ? "Continue in this session" : "Restore without opening a session", description: "Tasks are added to the current session" },
        { value: "cancel", title: "Cancel" },
      ])
      if (!c || c === "cancel") return
      if (c === "original") {
        opts.sessionID = rec.sessionID
        jump = true
      }
    } else if (!sessionID && rec.sessionID) opts.sessionID = rec.sessionID
    const r = await resume(rec, opts)
    if (!r.ok) return alert(r.code === "conflict" ? "Resumed with conflicts" : "Not resumed", r.message)
    if (jump) ctx.ui.router.navigate({ type: "session", sessionID: rec.sessionID })
    toast(r.message, "success", 9000)
    return r
  }

  async function resumeCmd(input) {
    const sessionID = currentSession()
    const list = listParked({ env })
    if (!list.length) return alert("Parked work", "Nothing is parked. Use /park [name] to put the current work aside.")
    const q = String(input ?? "").trim().toLowerCase()
    if (q) {
      const hit = list.find((x) => x.id === q) || list.find((x) => x.name.toLowerCase() === q) || list.find((x) => x.name.toLowerCase().includes(q))
      if (hit) return resumeOne(hit)
    }
    let action
    const picked = await ctx.ui.dialog.select({
      title: `Parked work (${list.length})`,
      placeholder: "Search parked work",
      options: pickerOptions(list, { dir: directory(sessionID) }),
      current: list[0].id,
      actions: [
        {
          bind: "ctrl+x",
          title: "remove (keeps git stash)",
          side: "right",
          onTrigger: (id) => {
            action = { discard: id }
            ctx.ui.dialog.clear()
          },
        },
      ],
    })
    if (action?.discard) {
      const rec = list.find((x) => x.id === action.discard)
      const ok = await ctx.ui.dialog.confirm({ title: "Remove from list?", message: `Remove "${rec?.name}" from the parked list? The git stash entry is kept, nothing is deleted.`, label: { confirm: "Remove", cancel: "Keep" } })
      if (ok) toast(discard(rec, { env }).message, "info", 8000)
      return resumeCmd()
    }
    if (picked === undefined) return
    const rec = list.find((x) => x.id === picked)
    if (rec) return resumeOne(rec)
  }

  return { park: parkCmd, resume: resumeCmd, resumeOne }
}

export default {
  id: "stash-session-tui",
  async setup(ctx) {
    const s = createStash(ctx)
    const guard = (fn) => (input) => {
      if (!stashEnabled()) return void ctx.ui.toast.show({ variant: "warning", title: "Stash session", message: "stash-session is switched off in /pm" })
      fn(input).catch((e) => ctx.ui.toast.show({ variant: "error", title: "Stash session", message: String(e?.message ?? e) }))
    }
    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        { id: "stash-session.park", title: "Park work", description: "Stash changes + tasks + note, resume later with /resume", group: "Session", palette: true, slash: { name: "park", arguments: true }, run: guard(s.park) },
        { id: "stash-session.resume", title: "Resume parked work", description: "Pick parked work and restore files, branch and tasks", group: "Session", palette: true, slash: { name: "resume", arguments: true }, run: guard(s.resume) },
      ],
    }))
  },
}
