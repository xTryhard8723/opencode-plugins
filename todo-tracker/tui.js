// opencode-todo-tracker (TUI side): live "Tasks" panel in the session sidebar + the /todos dialog.
//
//   sidebar   ✓ done  ▶ in progress  ○ pending  ✗ cancelled, with a progress bar; updates within ~1 s
//   /todos    (aliases /tasks, /todo)  or  ctrl+p -> "Tasks": the full list incl. TODO/FIXME noticed in code;
//             enter cycles a task  pending -> in_progress -> done -> pending, ctrl+d marks done, ctrl+x cancels
//
// TUI contract used (from @opencode/plugin/tui 2.4.2 types): ctx.ui.slot({ append: "sidebar.content", render }),
// ctx.storage.memory(key, { initial }) (reactive store), ctx.ui.router.current(), ctx.ui.dialog.select(...),
// ctx.keymap.layer(...), ctx.theme. The state files are written by server.js; this side polls their mtime once a second.

import { loadState, mutateState, stateFile, stamp, counts, progressBar, planItems, codeItems, ICON, trackerEnabled } from "./shared.js"

const CYCLE = { pending: "in_progress", in_progress: "done", done: "pending", cancelled: "pending" }

/** Plain view model for the sidebar (exported for tests). */
export function viewOf(state) {
  const c = counts(state)
  return {
    total: c.total,
    done: c.done,
    pct: c.pct,
    bar: progressBar(c, 8),
    code: c.code,
    items: planItems(state).slice(0, 15).map((x) => ({ id: x.id, icon: ICON[x.status], status: x.status, content: x.content, assignee: x.assignee || "" })),
  }
}

export function dialogOptions(state) {
  return [
    ...planItems(state).map((x) => ({ value: x.id, title: `${ICON[x.status]} ${x.content}`, description: [x.assignee, x.note].filter(Boolean).join(" · "), footer: `${x.id} · ${x.status.replace("_", " ")}`, category: "Tasks" })),
    ...codeItems(state).map((x) => ({ value: x.id, title: `${ICON[x.status]} ${x.content}`, footer: `${x.id} · ${x.status.replace("_", " ")}`, category: "Noticed in code (TODO/FIXME)" })),
  ]
}

export function createTodosDialog(ctx, { env = process.env } = {}) {
  const currentSession = () => {
    try {
      const r = ctx.ui.router.current()
      return r?.type === "session" ? r.sessionID : undefined
    } catch {
      return undefined
    }
  }
  async function open(currentId, sessionID = currentSession()) {
    if (!sessionID) {
      await ctx.ui.dialog.alert({ title: "Tasks", message: "Open a session first; tasks are tracked per session." })
      return
    }
    const state = loadState(sessionID, env)
    const options = dialogOptions(state)
    if (!options.length) {
      await ctx.ui.dialog.alert({ title: "Tasks", message: "No tasks in this session yet. Ask the agent to plan the work (todo_set), or use /ai-developer." })
      return
    }
    let action
    const later = (next) => {
      action = next
      ctx.ui.dialog.clear()
    }
    const picked = await ctx.ui.dialog.select({
      title: `Tasks ${counts(state).done}/${counts(state).total} · ${counts(state).pct}%`,
      placeholder: "Search tasks",
      options,
      current: currentId ?? options[0].value,
      actions: [
        { bind: "ctrl+d", title: "done", side: "right", onTrigger: (id) => later({ id, status: "done" }) },
        { bind: "ctrl+x", title: "cancel", side: "right", onTrigger: (id) => later({ id, status: "cancelled" }) },
      ],
    })
    if (picked !== undefined) action = { id: picked, cycle: true }
    if (!action) return
    mutateState(
      sessionID,
      (s) => {
        const it = s.items.find((x) => x.id === action.id)
        if (it) it.status = action.cycle ? CYCLE[it.status] || "pending" : action.status
      },
      env,
    )
    return open(action.id, sessionID)
  }
  return { open }
}

export default {
  id: "todo-tracker-tui",
  async setup(ctx) {
    const dialog = createTodosDialog(ctx)
    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "todo-tracker.open",
          title: "Tasks",
          description: "Session task list: done, in progress, pending",
          group: "Session",
          palette: true,
          slash: { name: "todos", aliases: ["tasks", "todo"] },
          run() {
            dialog.open().catch((e) => ctx.ui.toast.show({ variant: "error", title: "Tasks", message: String(e?.message ?? e) }))
          },
        },
      ],
    }))

    // live sidebar panel
    let TodoPanel
    try {
      ;({ TodoPanel } = await import("./panel.jsx"))
    } catch (e) {
      console.error("[todo-tracker] sidebar panel unavailable:", e?.message ?? e)
      return
    }
    const [store, set] = ctx.storage.memory("todo-tracker-view", { initial: { sessions: {} } })
    const watched = new Map() // sessionID -> stamp
    let on = trackerEnabled()
    const refresh = (id, force = false) => {
      const s = stamp(stateFile(id))
      if (!force && watched.get(id) === s) return
      watched.set(id, s)
      const v = on ? viewOf(loadState(id)) : undefined
      set((d) => {
        d.sessions[id] = v
      })
    }
    const timer = setInterval(() => {
      const now = trackerEnabled() // switched in /pm: hide or show the panel at once
      const flip = now !== on
      on = now
      for (const id of watched.keys()) {
        try {
          refresh(id, flip)
        } catch {}
      }
    }, 1000)
    timer.unref?.()
    const view = (id) => {
      if (!id) return undefined
      if (!watched.has(id)) queueMicrotask(() => refresh(id))
      return store.sessions[id]
    }
    const unclaim = ctx.ui.slot({
      append: "sidebar.content",
      render: (input) =>
        TodoPanel({
          get sessionID() {
            return input.sessionID
          },
          view,
          theme: ctx.theme,
        }),
    })
    return () => {
      clearInterval(timer)
      unclaim?.()
    }
  },
}
