// opencode-todo-tracker: a live task list for each session, with a graphical sidebar panel and /todos dialog.
//
// Install the whole folder: ~/.config/opencode/plugins/todo-tracker/  (server.js + shared.js + tui.js + panel.jsx)
//   server.js  tools todo_set / todo_update / todo_list, automatic tracking, the <todo-tracker> reminder (this file)
//   tui.js     /todos dialog (enter cycles a task's status) and a live "Tasks" panel in the session sidebar
//   panel.jsx  the sidebar panel (OpenCode's TUI compiles .jsx with its built-in Solid transform)
//
// What it does (all local, no LLM calls, no npm install, no build step):
//   - Tasks per session (pending / in_progress / done / cancelled, optional assignee such as "subagent:explore"),
//     stored in <data>/opencode/todo-tracker/<sessionID>.json, so they survive turns and restarts.
//   - Before every model request (ctx.session.hook("context")) while a task is still pending or in progress, a compact
//     <todo-tracker> block lists the open tasks, so the model does not say "done" too early. Nothing when all are done.
//   - When the agent delegates with the built-in `subagent` tool and mentions a task id (T3) in its description or
//     prompt, that task becomes in_progress with assignee "subagent:<agent>".
//   - New TODO / FIXME / HACK / XXX comments introduced by an edit are tracked gently as "noticed in code" (never
//     blocking) and drop off once the comment is gone.
//   - If you enable OpenCode's experimental native `todowrite` tool (experimental.todo / OPENCODE_FLAGS=todo), its
//     lists are mirrored here too. No tool name collides with it: ours are todo_set, todo_update, todo_list.
//
// OpenCode 2 contract used here (verified against @opencode/cli 2.4.2):
//   ctx.tool.transform(editor => editor.add(...)); ctx.tool.hook("execute.before" | "execute.after", ...)
//   ctx.session.hook("context", e => e.system.push({ type: "text", text }))   <- every model request
//
// Config: OPENCODE_TODO_AUTO on|off (default on: reminder + TODO scan + subagent assignment)
//         OPENCODE_TODO_SCAN on|off (default on)   OPENCODE_TODO_DIR (state folder)

import path from "node:path"
import { readFile, stat } from "node:fs/promises"
import { loadState, mutateState, setPlan, updateItem, render, reminder, newTodos, syncCodeTodos, normStatus, findItem } from "./shared.js"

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

const PLUGIN_ID = "todo-tracker"
const TOOL_NAMES = ["todo_set", "todo_update", "todo_list"]
const EDIT_TOOLS = new Set(["write", "edit", "multiedit", "multi_edit", "patch", "apply_patch", "slim_edit"])
const SCAN_EXT = /\.(?:cs|vb|fs|js|mjs|cjs|jsx|ts|tsx|py|go|rs|java|kt|swift|c|cc|cpp|h|hpp|rb|php|sql|ps1|psm1|sh|bash|lua|dart|scala|xaml|xml|html|css|scss|vue|svelte|ya?ml|toml|razor|cshtml)$/i
const MAX_SCAN = 1_000_000

const flag = (v, d) => (v === undefined || v === "" ? d : !/^(?:0|off|false|no)$/i.test(String(v).trim()))

const itemSchema = {
  type: "object",
  properties: {
    content: { type: "string", description: "What the task is, one line." },
    status: { type: "string", enum: ["pending", "in_progress", "done", "cancelled"], description: "Default pending." },
    assignee: { type: "string", description: 'Optional: who works on it, e.g. "subagent:explore", "subagent:general", "me".' },
    note: { type: "string", description: "Optional short note (result, reason for cancelling)." },
    id: { type: "string", description: "Optional existing id (T1, T2...) to keep." },
  },
  required: ["content"],
  additionalProperties: false,
}

export function defineTools(env = process.env) {
  return [
    {
      name: "todo_set",
      description:
        "Create or replace the task checklist for this session (shown live to the user in the sidebar and /todos). Use it at the start of any multi-step job: break the work into concrete, independently verifiable tasks. mode=replace (default) rewrites the list but keeps ids/status of tasks with the same text; mode=append adds tasks.",
      input: {
        type: "object",
        properties: {
          items: { type: "array", items: itemSchema, minItems: 0, description: "The tasks in order. An empty list with mode=replace clears the checklist." },
          mode: { type: "string", enum: ["replace", "append"], description: "Default replace." },
        },
        required: ["items"],
        additionalProperties: false,
      },
      async execute(input, context) {
        const state = mutateState(context?.sessionID, (s) => setPlan(s, input?.items, { mode: input?.mode === "append" ? "append" : "replace" }), env)
        return { content: render(state) }
      },
    },
    {
      name: "todo_update",
      description:
        "Update tasks: mark in_progress when you start one, done when it is finished and verified, cancelled (with a note) when dropped; set assignee when you hand a task to a subagent. Refer to a task by id (T3), position (3) or part of its text. Pass one update or several in `updates`.",
      input: {
        type: "object",
        properties: {
          id: { type: "string", description: "Task id (T3), position (3) or text." },
          status: { type: "string", enum: ["pending", "in_progress", "done", "cancelled"] },
          assignee: { type: "string", description: 'e.g. "subagent:general" (empty string clears).' },
          note: { type: "string" },
          content: { type: "string", description: "New text for the task." },
          updates: { type: "array", items: { type: "object", properties: { id: { type: "string" }, status: { type: "string", enum: ["pending", "in_progress", "done", "cancelled"] }, assignee: { type: "string" }, note: { type: "string" }, content: { type: "string" } }, required: ["id"], additionalProperties: false } },
        },
        additionalProperties: false,
      },
      async execute(input, context) {
        const list = Array.isArray(input?.updates) && input.updates.length ? input.updates : [input || {}]
        const changed = []
        const errors = []
        const state = mutateState(
          context?.sessionID,
          (s) => {
            for (const u of list) {
              try {
                const it = updateItem(s, u)
                changed.push(`${it.id} → ${it.status}`)
              } catch (e) {
                errors.push(e.message)
              }
            }
          },
          env,
        )
        return { content: `${changed.length ? `Updated ${changed.join(", ")}.` : "Nothing updated."}${errors.length ? `\n${errors.join("\n")}` : ""}\n\n${render(state)}` }
      },
    },
    {
      name: "todo_list",
      description: "Show this session's task checklist with status icons (✓ done, ▶ in progress, ○ pending) and a progress bar.",
      input: { type: "object", properties: {}, additionalProperties: false },
      async execute(_input, context) {
        return { content: render(loadState(context?.sessionID, env)) }
      },
    },
  ]
}

/** Converts native todowrite input ({ todos: [{ content, status }] }) into our plan. */
export function mirrorTodowrite(state, input) {
  const todos = Array.isArray(input?.todos) ? input.todos : []
  return setPlan(state, todos.map((t) => ({ content: t?.content ?? "", status: normStatus(t?.status) })), { mode: "replace" })
}

/** Task ids (T3) mentioned by a subagent call. */
export function mentionedTasks(input) {
  const text = `${input?.description ?? ""}\n${String(input?.prompt ?? "").slice(0, 4000)}`
  return [...new Set([...text.matchAll(/\bT(\d{1,3})\b/g)].map((m) => `T${m[1]}`))]
}

const inputPaths = (input) => {
  if (!input || typeof input !== "object") return []
  const out = []
  for (const k of ["path", "filePath", "file_path", "file"]) if (typeof input[k] === "string") out.push(input[k])
  for (const key of ["patch", "patchText"]) if (typeof input[key] === "string") for (const m of input[key].matchAll(/^\*\*\* (?:Add|Update) File: (.+)$/gm)) out.push(m[1].trim())
  return [...new Set(out)]
}

async function readSmall(file) {
  try {
    const st = await stat(file)
    if (!st.isFile() || st.size > MAX_SCAN) return undefined
    return await readFile(file, "utf8")
  } catch {
    return ""
  }
}

export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    const env = process.env
    const o = ctx?.options || {}
    const auto = flag(env.OPENCODE_TODO_AUTO ?? o.auto, true)
    const scan = auto && flag(env.OPENCODE_TODO_SCAN ?? o.scan, true)
    const root = () => ctx?.location?.directory || process.cwd()
    const before = new Map() // call id -> Map(file -> text before)

    await ctx.tool.transform((editor) => {
      for (const tool of gateTools(PLUGIN_ID, defineTools(env))) editor.add({ ...tool, options: { codemode: false } })
    })

    await ctx.session.hook("context", async (event) => {
      if (!pluginEnabled(PLUGIN_ID)) return hideTools(event, TOOL_NAMES)
      if (!auto) return
      try {
        const text = reminder(loadState(event.sessionID, env))
        if (text && Array.isArray(event.system)) event.system.push({ type: "text", text })
      } catch {}
    })

    await ctx.tool.hook("execute.before", async (event) => {
      if (!auto || !pluginEnabled(PLUGIN_ID)) return
      try {
        if (event.tool === "subagent" || event.tool === "task") {
          const ids = mentionedTasks(event.input)
          if (!ids.length) return
          const agent = String(event.input?.agent || event.input?.subagent_type || "general")
          mutateState(
            event.sessionID,
            (s) => {
              for (const id of ids) {
                const it = findItem(s, id)
                if (it && it.status !== "done" && it.status !== "cancelled") Object.assign(it, { status: "in_progress", assignee: `subagent:${agent}` })
              }
            },
            env,
          )
        } else if (scan && EDIT_TOOLS.has(event.tool)) {
          const files = new Map()
          for (const p of inputPaths(event.input).slice(0, 8)) {
            const abs = path.resolve(root(), p)
            if (!SCAN_EXT.test(abs)) continue
            const text = await readSmall(abs)
            if (text !== undefined) files.set(abs, text)
          }
          if (files.size) before.set(event.id, files)
        }
      } catch {}
    })

    await ctx.tool.hook("execute.after", async (event) => {
      const snap = before.get(event.id)
      before.delete(event.id)
      if (!auto || !pluginEnabled(PLUGIN_ID) || event.status !== "completed") return
      try {
        if (event.tool === "todowrite") {
          mutateState(event.sessionID, (s) => mirrorTodowrite(s, event.input), env)
          return
        }
        if (!snap) return
        const changes = []
        for (const [abs, beforeText] of snap) {
          const afterText = await readSmall(abs)
          if (afterText === undefined) continue
          const added = newTodos(beforeText, afterText)
          const rel = path.relative(root(), abs).split(path.sep).join("/")
          const state = loadState(event.sessionID, env)
          const tracked = state.items.some((x) => x.source === "code" && x.file === rel)
          if (!added.length && !tracked) continue
          changes.push([rel, added, afterText])
        }
        if (changes.length) mutateState(event.sessionID, (s) => changes.forEach(([rel, added, text]) => syncCodeTodos(s, rel, added, text)), env)
      } catch {}
    })

    return () => before.clear()
  },
}
