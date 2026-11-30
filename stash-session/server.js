// opencode-stash-session: park unfinished work and come back to it later.
//
// Install the whole folder: ~/.config/opencode/plugins/stash-session/  (server.js + shared.js + tui.js)
//   server.js  tools session_park / session_resume / session_parked_list / session_park_discard + a short hint (this file)
//   tui.js     /park [name] and /resume (picker dialog: restore files + tasks, switch branch, jump to the session)
//
// A parked item = git stash of the working tree (incl. untracked files, message "opencode-park: <name> [<id>]")
//               + a copy of the session's todo-tracker tasks + session id + branch + a short note.
// Stored in <data>/opencode/stash-session/<id>.json (OPENCODE_PARK_DIR overrides). Resuming applies the stash by its
// commit sha and drops it only after a clean apply; on conflicts the stash is kept (see shared.js for all rules).
//
// OpenCode 2 contract used here (verified against @opencode/cli 2.4.2 types in @opencode/plugin/dist/promise):
//   ctx.tool.transform(editor => editor.add({ name, description, input, execute(input, { sessionID }) }))
//   ctx.session.hook("context", e => e.system.push({ type: "text", text }))   <- every model request
//   ctx.session.get({ sessionID }) -> SessionInfo { title, location: { directory } }
//   ctx.location.directory (project directory of this server instance)
//   ctx.permission.assert({ sessionID, action: "stash-session.discard", resources }) + ctx.permission.hook("evaluate")
//     -> OpenCode's own approval prompt before session_park_discard removes an item (checked in the 2.4.2 binary)
//
// Config: OPENCODE_PARK_HINT on|off (default on: one <stash-session> line while something is parked for this project)
//         OPENCODE_PARK_DISCARD_ASK on|off (default on: session_park_discard always asks for approval)
//         OPENCODE_PARK_DIR (record folder)   OPENCODE_PARK_GIT (git executable, default "git")

import { statSync } from "node:fs"
import { PLUGIN_ID, park, resume, discard, listParked, findParked, renderList, hint, parkDir } from "./shared.js"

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

const TOOL_NAMES = ["session_park", "session_resume", "session_parked_list", "session_park_discard"]
const flag = (v, d) => (v === undefined || v === "" ? d : !/^(?:0|off|false|no)$/i.test(String(v).trim()))

export function defineTools({ env = process.env, directory = () => process.cwd(), sessionInfo = async () => undefined, askPermission = async () => {} } = {}) {
  const dirOf = async (sessionID) => {
    try {
      const info = await sessionInfo(sessionID)
      return { dir: info?.location?.directory || directory(), title: info?.title || "" }
    } catch {
      return { dir: directory(), title: "" }
    }
  }
  return [
    {
      name: "session_park",
      description:
        "Park the current unfinished work so it can be resumed later: git-stashes all uncommitted changes INCLUDING untracked files (the working tree becomes clean), saves this session's task list, the branch and a short note. Use only when the user asks to park / put aside / stash the session's work. Refuses (changing nothing) during a merge/rebase or with unmerged files.",
      input: {
        type: "object",
        properties: {
          name: { type: "string", description: "Short name, e.g. \"PROJ-123 login fix\". Default: session title or branch." },
          note: { type: "string", description: "One or two sentences: what was being done and what is next. Default: generated from the task list." },
        },
        additionalProperties: false,
      },
      async execute(input, context) {
        const { dir, title } = await dirOf(context?.sessionID)
        try {
          const r = await park({ dir, sessionID: context?.sessionID, sessionTitle: title, name: input?.name, note: input?.note, env })
          return { content: `${r.message}\nResume later with /resume in the TUI or session_resume.` }
        } catch (e) {
          return { content: `Not parked: ${e?.message ?? e}` }
        }
      },
    },
    {
      name: "session_resume",
      description:
        "Resume parked work: switches back to its branch (default), restores the stashed files (git stash apply, the stash is dropped only after a clean apply) and merges its tasks into THIS session's task list. Refuses with a reason (changing nothing) when the working tree has uncommitted changes, unless parkFirst or force. On conflicts the stash is kept: resolve, then call again to finish. Use only when the user asks.",
      input: {
        type: "object",
        properties: {
          ref: { type: "string", description: "Parked item: id, number from session_parked_list (1 = newest) or name. Default: newest." },
          branch: { type: "string", enum: ["original", "current"], description: "original (default): switch to the parked branch first; current: apply on the current branch." },
          parkFirst: { type: "boolean", description: "Park the current uncommitted changes first (as a new parked item), then resume. Default false." },
          force: { type: "boolean", description: "Apply on top of uncommitted changes (only when no branch switch is needed). Default false; prefer parkFirst." },
          todos: { type: "boolean", description: "Restore the parked tasks into this session (default true)." },
        },
        additionalProperties: false,
      },
      async execute(input, context) {
        const r = await resume(input?.ref, { sessionID: context?.sessionID, branch: input?.branch === "current" ? "current" : "original", parkFirst: input?.parkFirst === true, force: input?.force === true, todos: input?.todos !== false, env })
        const other = r.ok && r.record?.sessionID && r.record.sessionID !== context?.sessionID ? `\nIt was parked in another session (${r.record.sessionTitle || r.record.sessionID}); the user can open it from /resume or /sessions.` : ""
        return { content: `${r.ok ? "" : "Not resumed. "}${r.message}${other}` }
      },
    },
    {
      name: "session_parked_list",
      description: "List parked work (name, branch, files, tasks, note, age), newest first.",
      input: { type: "object", properties: { all: { type: "boolean", description: "Include resumed and discarded items. Default false." } }, additionalProperties: false },
      async execute(input, context) {
        const { dir } = await dirOf(context?.sessionID)
        return { content: renderList(listParked({ env, all: input?.all === true }), { dir }) }
      },
    },
    {
      name: "session_park_discard",
      description:
        "Remove a parked item from the list WITHOUT deleting its git stash (it stays in `git stash list`). Ask the user first and only call it with confirm=true after they said yes; OpenCode may also ask them for permission.",
      input: {
        type: "object",
        properties: {
          ref: { type: "string", description: "id, number or name" },
          confirm: { type: "boolean", description: "Must be true, and only after the user explicitly confirmed removing this item." },
        },
        required: ["ref", "confirm"],
        additionalProperties: false,
      },
      async execute(input, context) {
        const rec = findParked(input?.ref, { env })
        if (!rec) return { content: `No parked item "${input?.ref ?? ""}". Use session_parked_list.` }
        if (input?.confirm !== true) return { content: `Not removed. Ask the user: remove "${rec.name}" (${rec.id}) from the parked list? (its git stash is kept). Then call again with confirm=true.` }
        await askPermission(context, rec) // throws when the user rejects
        return { content: discard(rec, { env }).message }
      },
    },
  ]
}

export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    const env = process.env
    const o = ctx?.options || {}
    const showHint = flag(env.OPENCODE_PARK_HINT ?? o.hint, true)
    const directory = () => ctx?.location?.directory || process.cwd()
    const sessionInfo = async (sessionID) => (sessionID && ctx?.session?.get ? await ctx.session.get({ sessionID }) : undefined)

    // OpenCode's own approval prompt for removing a parked item (ctx.permission.assert, verified in 2.4.2 types).
    // Whether it actually prompts depends on the user's permission rules (e.g. --auto allows everything).
    const askPermission = async (context, rec) => {
      if (!ctx?.permission?.assert || !context?.sessionID) return
      await ctx.permission.assert({ sessionID: context.sessionID, agent: context.agent, action: "stash-session.discard", resources: [rec.id], metadata: { name: rec.name }, ...(context.messageID && context.id ? { source: { type: "tool", messageID: context.messageID, id: context.id } } : {}) })
    }

    // Removing a parked item always asks by default: an "allow" (default rule, --auto) becomes "ask" for this one
    // action. A "deny" rule stays. OPENCODE_PARK_DISCARD_ASK=off keeps OpenCode's normal decision.
    if (flag(env.OPENCODE_PARK_DISCARD_ASK ?? o.discardAsk, true) && ctx?.permission?.hook) {
      await ctx.permission.hook("evaluate", (e) => {
        if (e.action === "stash-session.discard" && e.effect === "allow") e.effect = "ask"
      })
    }

    await ctx.tool.transform((editor) => {
      for (const tool of gateTools(PLUGIN_ID, defineTools({ env, directory, sessionInfo, askPermission }))) editor.add({ ...tool, options: { codemode: false } })
    })

    let cache = { stamp: "", list: [] } // re-read only when the record folder changes (one stat per request)
    const dirStamp = () => {
      try {
        const st = statSync(parkDir(env))
        return `${st.mtimeMs}:${st.size}`
      } catch {
        return "missing"
      }
    }
    await ctx.session.hook("context", async (event) => {
      if (!pluginEnabled(PLUGIN_ID)) return hideTools(event, TOOL_NAMES)
      if (!showHint) return
      try {
        const st = dirStamp()
        if (st !== cache.stamp) cache = { stamp: st, list: st === "missing" ? [] : listParked({ env }) }
        const text = hint(cache.list, { dir: directory(), sessionID: event.sessionID })
        if (text && Array.isArray(event.system)) event.system.push({ type: "text", text })
      } catch {}
    })
  },
}
