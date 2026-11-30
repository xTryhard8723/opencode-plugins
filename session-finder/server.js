// opencode-session-finder: search your past OpenCode sessions and see where you worked on what.
//
// Install the whole folder: ~/.config/opencode/plugins/session-finder/  (server.js + shared.js + tui.js)
//   server.js  tools session_search / session_summary, background indexing, recall hint (this file)
//   tui.js     /find [--all|--current] <words>: pick a session to open it, or ctrl+y to add its summary here
//
// What it does (all local, no LLM calls, no npm install, no build step):
//   - Keeps a small full-text index of your sessions in <data>/opencode/session-finder/index.json: title, folder,
//     first prompt, your messages, agent replies, compaction summaries and files the agent touched. It is refreshed
//     in the background (shortly after start and whenever a session goes idle) and only re-reads changed sessions.
//   - session_search: the agent can look up earlier sessions itself ("where did we fix the upload timeout?").
//     Matching ignores case and diacritics; every word must match; title, first prompt and file names weigh most.
//   - session_summary: a compact summary of one past session (what was asked, files touched, where it ended).
//   - When your prompt refers to earlier work ("last time", "previous session", "minule", "kde jsem řešil..."), a
//     one-line <session-finder> hint reminds the model that session_search exists. Nothing otherwise.
//
// OpenCode 2 contract used here (verified against @opencode/cli 2.4.2, by running it):
//   ctx.session.list({ limit, order: "desc", cursor }) -> { data: Session.Info[], cursor: { next } }  (all projects;
//       its own `search` matches titles only, so this plugin indexes message text itself)
//   ctx.session.context({ sessionID }) -> SessionMessage.Info[]  (messages after the last compaction; the full history
//       is only reachable from the TUI client, so the TUI side indexes "full" documents into the same file)
//   ctx.session.get({ sessionID }); ctx.session.hook("context" | "experimental.idle", ...); ctx.tool.transform(...)
//
// Config: OPENCODE_SESSION_FINDER_AUTO on|off (default on: background indexing + recall hint)
//         OPENCODE_SESSION_FINDER_MAX (newest sessions to index, default 400)
//         OPENCODE_SESSION_FINDER_DIR (index folder)

import { loadIndex, refreshIndex, buildDoc, saveIndex, better, search, renderResults, summarize, norm, RECALL_RE, searchMessages, renderMessageResults } from "./shared.js"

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

const PLUGIN_ID = "session-finder"
const TOOL_NAMES = ["session_search", "session_summary"]
const flag = (v, d) => (v === undefined || v === "" ? d : !/^(?:0|off|false|no)$/i.test(String(v).trim()))

/** Server-side fetchers over the plugin API. */
export function serverSource(ctx) {
  return {
    listPage: (cursor) => ctx.session.list({ limit: 100, order: "desc", ...(cursor ? { cursor } : {}) }),
    readMessages: (info) => ctx.session.context({ sessionID: info.id }),
  }
}

/** Re-index one session right away (used when it goes idle). */
export async function indexOne(ctx, sessionID, env = process.env) {
  const info = await ctx.session.get({ sessionID })
  if (!info?.id) return undefined
  const messages = await ctx.session.context({ sessionID })
  const index = loadIndex(env)
  const doc = better(index.docs[info.id], buildDoc(info, messages, "context"))
  saveIndex({ ...index, docs: { ...index.docs, [info.id]: doc } }, env)
  return doc
}

export function defineTools(ctx, { env = process.env, maxSessions = 400, ensureFresh } = {}) {
  const fresh = ensureFresh || (() => refreshIndex({ ...serverSource(ctx), source: "context", maxSessions, env }))
  return [
    {
      name: "session_search",
      description:
        "Search the user's past OpenCode sessions (all projects by default) by words that appear in their titles, prompts, agent replies, compaction summaries or touched file names. Use it when the user refers to earlier work (\"last time\", \"where did we fix X\", \"minule\") or when knowing how something was done before would help. Returns session ids, titles, dates, folders and a matching snippet; then call session_summary for details. scope=current searches only this session's own messages. Omit query to list the most recent sessions.",
      input: {
        type: "object",
        properties: {
          query: { type: "string", description: "Distinctive words, names, ticket keys (e.g. PROJ-123), file names. Every word must match. \"Quote\" phrases." },
          scope: { type: "string", enum: ["all", "current", "project"], description: "all (default): every past session in every project; current: messages of this session only (after its last compaction, plus the compaction summary); project: past sessions of this project only." },
          limit: { type: "number", description: "Max results, default 8, at most 30." },
          include_subagents: { type: "boolean", description: "Also return subagent child sessions. Default false." },
        },
        additionalProperties: false,
      },
      async execute(input, context) {
        if (input?.scope === "current") {
          if (!context?.sessionID) return { content: "No current session." }
          const messages = await ctx.session.context({ sessionID: context.sessionID })
          const results = searchMessages(messages, input?.query || "", { limit: Math.min(Number(input?.limit) || 8, 30) })
          return { content: renderMessageResults(results, input?.query || "", "\n(Searched the messages after the last compaction and the compaction summary.)") }
        }
        let note = ""
        try {
          await fresh()
        } catch (e) {
          note = `\n(Index refresh failed, results may be stale: ${e?.message ?? e})`
        }
        const results = search(loadIndex(env), input?.query || "", {
          scope: input?.scope || "all",
          projectID: ctx?.location?.project?.id,
          directory: ctx?.location?.directory,
          limit: Math.min(Number(input?.limit) || 8, 30),
          includeSubagents: !!input?.include_subagents,
          exclude: context?.sessionID ? [context.sessionID] : [],
        })
        return { content: renderResults(results, input?.query || "") + note }
      },
    },
    {
      name: "session_summary",
      description:
        "Summarize one past OpenCode session by id (from session_search): title, folder, dates, first and later requests, compaction summary, files touched and the agent's last reply.",
      input: {
        type: "object",
        properties: { sessionID: { type: "string", description: "Session id, e.g. ses_..." } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      async execute(input) {
        const id = String(input?.sessionID || "").trim()
        if (!id) return { content: "Pass a sessionID from session_search." }
        let doc = loadIndex(env).docs[id]
        if (!doc) {
          try {
            doc = await indexOne(ctx, id, env)
          } catch (e) {
            return { content: `No session "${id}": ${e?.message ?? e}` }
          }
        }
        return { content: doc ? summarize(doc) : `No session "${id}".` }
      },
    },
  ]
}

/** Text of the newest user message in a model request (for the recall hint). */
export function lastUserText(messages) {
  if (!Array.isArray(messages)) return ""
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m?.role !== "user") continue
    if (typeof m.content === "string") return m.content
    if (Array.isArray(m.content)) return m.content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("\n")
    return ""
  }
  return ""
}

export const RECALL_HINT =
  '<session-finder>The user may be referring to work from an earlier session. If it would help, call session_search with distinctive words (names, files, ticket keys) to find it, then session_summary for the details. Do not guess what happened before.</session-finder>'

export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    const env = process.env
    const o = ctx?.options || {}
    const auto = flag(env.OPENCODE_SESSION_FINDER_AUTO ?? o.auto, true)
    const maxSessions = Math.max(10, Number(env.OPENCODE_SESSION_FINDER_MAX ?? o.maxSessions) || 400)
    let running = null
    let lastRun = 0
    const ensureFresh = (minAgeMs = 15000) => {
      if (running) return running
      if (Date.now() - lastRun < minAgeMs) return Promise.resolve()
      running = refreshIndex({ ...serverSource(ctx), source: "context", maxSessions, env })
        .catch(() => {})
        .finally(() => {
          lastRun = Date.now()
          running = null
        })
      return running
    }

    await ctx.tool.transform((editor) => {
      for (const tool of gateTools(PLUGIN_ID, defineTools(ctx, { env, maxSessions, ensureFresh }))) editor.add({ ...tool, options: { codemode: false } })
    })

    await ctx.session.hook("context", async (event) => {
      if (!pluginEnabled(PLUGIN_ID)) return hideTools(event, TOOL_NAMES)
      if (!auto) return
      try {
        if (RECALL_RE.test(norm(lastUserText(event.messages))) && Array.isArray(event.system)) event.system.push({ type: "text", text: RECALL_HINT })
      } catch {}
    })

    const timers = new Set()
    const later = (ms, fn) => {
      const t = setTimeout(() => {
        timers.delete(t)
        fn()
      }, ms)
      t.unref?.()
      timers.add(t)
    }
    if (auto) {
      // first index build in the background, after OpenCode finished starting
      later(8000, () => pluginEnabled(PLUGIN_ID) && ensureFresh(0))
      await ctx.session.hook("experimental.idle", async (event) => {
        const id = event?.sessionID
        if (!id || !pluginEnabled(PLUGIN_ID)) return
        later(1500, () => indexOne(ctx, id, env).catch(() => {})) // never delay the session going idle
      })
    }

    return () => {
      for (const t of timers) clearTimeout(t)
      timers.clear()
    }
  },
}
