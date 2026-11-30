// opencode-session-finder (TUI side): the /find dialog (the plugin's only slash command; also ctrl+p -> "Find session").
//
//   /find                 asks for the scope (All sessions / Current session), then for the words
//   /find <words>         searches all past sessions (every project)          same as /find --all <words>
//   /find --current <w>   searches the messages of the session that is open now
//
//   All sessions: title, snippet of the matching message, date and folder. Typing in the dialog searches again.
//     enter    open that session (focuses its tab when session tabs are on)
//     ctrl+y   add a short summary of it to the current session; it is sent with your next message
//   Current session: the matching messages (you / agent / summary) with time; enter shows the whole message.
//
// TUI contract used (from @opencode/plugin/tui 2.4.2 types, exercised in the real TUI):
//   ctx.keymap.layer({ commands: [{ slash: { name: "find", arguments: true }, run(input) }] })
//   ctx.ui.dialog.prompt / select({ options, search, actions }) / alert / clear, ctx.ui.toast.show
//   ctx.ui.router.current() / navigate({ type: "session", sessionID }), ctx.ui.tabs.enabled() / focus(sessionID)
//   ctx.client.session.list({ limit, order, cursor }), ctx.client.message.list({ sessionID, limit, order, cursor })
//     (the full history, unlike the server plugin API), ctx.client.session.synthetic({ sessionID, text, delivery: "steer", resume: false })

import { loadIndex, refreshIndex, search, summarize, displayTitle, fmtDate, shortDir, parseFindArgs, searchMessages } from "./shared.js"
import { pluginEnabled } from "./server.js"

const PLUGIN_ID = "session-finder"

/** Full-history fetchers over the TUI's OpenCode client. */
export function tuiSource(client) {
  return {
    listPage: (cursor) => client.session.list({ limit: 100, order: "desc", ...(cursor ? { cursor } : {}) }),
    async readMessages(info) {
      try {
        const out = []
        let cursor
        for (let page = 0; page < 25; page++) {
          const res = await client.message.list({ sessionID: info.id, limit: 200, order: "asc", ...(cursor ? { cursor } : {}) })
          const data = Array.isArray(res?.data) ? res.data : []
          out.push(...data)
          cursor = res?.cursor?.next
          if (!cursor || !data.length) break
        }
        return out
      } catch {
        return client.session.context({ sessionID: info.id }) // older servers: messages after the last compaction
      }
    },
  }
}

/** Dialog options: ranked matches first, then every other indexed session (so typing can find them too). */
export function dialogOptions(index, query, { exclude = [], max = 300 } = {}) {
  const matches = query ? search(index, query, { limit: 100, exclude }) : []
  const rest = search(index, "", { limit: max, exclude })
  const seen = new Set()
  const opts = []
  const add = ({ doc, snippet }, matched) => {
    if (seen.has(doc.id)) return
    seen.add(doc.id)
    opts.push({
      value: doc.id,
      title: displayTitle(doc),
      description: matched && snippet?.text ? `${snippet.field ? `${snippet.field}: ` : ""}${snippet.text}` : doc.first || "",
      footer: `${fmtDate(doc.updated || doc.created)} · ${shortDir(doc.dir, 36)}`,
    })
  }
  for (const r of matches) add(r, true)
  const matched = opts.length
  for (const r of rest) add(r, false)
  return { options: opts, matched }
}

/** The dialog's own search: empty input -> the /find matches; typed words -> full-text search over the options. */
export function dialogSearch(index, query, matched) {
  return (typed, options) => {
    const q = String(typed ?? "").trim()
    if (!q) return query ? options.slice(0, matched) : options
    const allowed = new Map(options.map((o) => [o.value, o]))
    return search(index, q, { limit: 100 })
      .map((r) => allowed.get(r.doc.id))
      .filter(Boolean)
  }
}

export function createFinder(ctx, { env = process.env } = {}) {
  let running = null
  const refresh = (onProgress) => {
    if (!running) {
      running = refreshIndex({ ...tuiSource(ctx.client), source: "full", env, maxSessions: Number(env.OPENCODE_SESSION_FINDER_MAX) || 400, onProgress }).finally(() => {
        running = null
      })
    }
    return running
  }
  const currentSession = () => {
    try {
      const r = ctx.ui.router.current()
      return r?.type === "session" ? r.sessionID : undefined
    } catch {
      return undefined
    }
  }
  const openSession = (id) => {
    try {
      if (ctx.ui.tabs?.enabled?.() && ctx.ui.tabs.focus(id)) return
    } catch {}
    ctx.ui.router.navigate({ type: "session", sessionID: id })
  }
  async function insertSummary(id) {
    const target = currentSession()
    const doc = loadIndex(env).docs[id]
    if (!target) {
      await ctx.ui.dialog.alert({ title: "Find session", message: "Open the session that should get the summary first, then use ctrl+y in /find." })
      return
    }
    if (!doc) return
    await ctx.client.session.synthetic({ sessionID: target, text: summarize(doc), description: `session-finder: ${displayTitle(doc)}`, delivery: "steer", resume: false })
    ctx.ui.toast.show({ variant: "success", title: "Find session", message: `Summary of "${displayTitle(doc)}" will be sent with your next message.` })
  }

  async function ask() {
    const scope = await ctx.ui.dialog.select({
      title: "Find in",
      options: [
        { value: "all", title: "All sessions", description: "every past session, in every project" },
        { value: "current", title: "Current session", description: "messages of the session that is open now", disabled: !currentSession() },
      ],
    })
    if (scope === undefined) return undefined
    const typed = await ctx.ui.dialog.prompt({
      title: scope === "current" ? "Find in this session" : "Find session",
      description: 'Words to look for: names, file names, PROJ-123, "quoted phrase". Empty = newest.',
      placeholder: "upload timeout",
    })
    if (typed === undefined) return undefined
    return { scope, query: typed.trim() }
  }

  async function findInCurrent(query) {
    const id = currentSession()
    if (!id) {
      await ctx.ui.dialog.alert({ title: "Find in this session", message: "Open a session first (or use /find <words> to search all sessions)." })
      return
    }
    const messages = await tuiSource(ctx.client).readMessages({ id })
    const results = searchMessages(messages, query, { limit: 100 })
    if (!results.length) {
      await ctx.ui.dialog.alert({ title: "Find in this session", message: query ? `Nothing in this session matches "${query}".` : "This session has no messages yet." })
      return
    }
    const byId = new Map(results.map((r) => [r.id, r]))
    const pending = ctx.ui.dialog.select({
      title: query ? `This session: "${query}" (${results.length})` : "This session: newest messages",
      placeholder: "Filter",
      options: results.map((r) => ({ value: r.id, title: r.role, description: r.snippet, footer: fmtDate(r.time) })),
    })
    try {
      ctx.ui.dialog.set({ size: "xlarge" })
    } catch {}
    const picked = await pending
    const r = picked !== undefined && byId.get(picked)
    if (r) await ctx.ui.dialog.alert({ title: `${r.role} · ${fmtDate(r.time)}`, message: r.text.length > 4000 ? `${r.text.slice(0, 4000)}…` : r.text })
  }

  async function find(input) {
    if (!pluginEnabled(PLUGIN_ID)) {
      await ctx.ui.dialog.alert({ title: "Find session", message: "session-finder is disabled in the plugin manager (/pm)." })
      return
    }
    let { scope, query, empty } = parseFindArgs(input)
    if (empty) {
      const asked = await ask()
      if (!asked) return
      ;({ scope, query } = asked)
    }
    if (scope === "current") return findInCurrent(query)
    let toasted = false
    try {
      await refresh((done, total) => {
        if (!toasted && total > 15) {
          toasted = true
          ctx.ui.toast.show({ variant: "info", title: "Find session", message: `Indexing ${total} sessions…` })
        }
      })
    } catch (e) {
      ctx.ui.toast.show({ variant: "warning", title: "Find session", message: `Index refresh failed, results may be stale: ${e?.message ?? e}` })
    }
    const index = loadIndex(env)
    const here = currentSession()
    const { options, matched } = dialogOptions(index, query, { exclude: here ? [here] : [] })
    if (!options.length) {
      await ctx.ui.dialog.alert({ title: "Find session", message: "No past sessions found yet." })
      return
    }
    let action
    const pending = ctx.ui.dialog.select({
      title: query ? (matched ? `Sessions matching "${query}" (${matched})` : `No session matches "${query}"; type to search`) : "Recent sessions",
      placeholder: "Type to search all sessions",
      options,
      search: dialogSearch(index, query, matched),
      actions: [
        {
          bind: "ctrl+y",
          title: "add summary here",
          side: "right",
          onTrigger: (id) => {
            action = { type: "insert", id }
            ctx.ui.dialog.clear()
          },
        },
      ],
    })
    try {
      ctx.ui.dialog.set({ size: "xlarge" }) // room for the snippet next to the title
    } catch {}
    const picked = await pending
    if (action?.type === "insert") return insertSummary(action.id)
    if (picked !== undefined) openSession(picked)
  }
  return { find, refresh, openSession, insertSummary }
}

export default {
  id: "session-finder-tui",
  async setup(ctx) {
    const finder = createFinder(ctx)
    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "session-finder.find",
          title: "Find session",
          description: "Search past sessions (or --current: this one) by what was said in them",
          group: "Session",
          palette: true,
          slash: { name: "find", arguments: true },
          run(input) {
            finder.find(input).catch((e) => ctx.ui.toast.show({ variant: "error", title: "Find session", message: String(e?.message ?? e) }))
          },
        },
      ],
    }))
    // build the full-history index in the background so the first /find is quick
    const t = setTimeout(() => {
      if (pluginEnabled(PLUGIN_ID)) finder.refresh().catch(() => {})
    }, 12000)
    t.unref?.()
    return () => clearTimeout(t)
  },
}
