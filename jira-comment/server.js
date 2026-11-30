// opencode-jira-comment: a short changelog-style comment on the Jira ticket, built from what this session actually
// did, so everybody on the ticket sees what is done and how much is left. It never posts without your confirmation.
//
// Install the whole folder: ~/.config/opencode/plugins/jira-comment/  (server.js + shared.js + tui.js)
//   server.js  tool jira_comment (preview / post), the forced approval prompt, REST fallback (this file)
//   tui.js     /jira-comment [TICKET] [note]: builds the draft, shows the preview dialog, posts after "Post"
//
// The draft (no LLM call): todo-tracker tasks of the session (done vs pending / in progress), the commits of the
// branch (`git log <base>..HEAD`, "PROJ-123 | " prefixes stripped) and `git diff --shortstat`. Ticket: argument, else
// the branch name (pkr/PROJ-123, feature/proj-123-...), else the "PROJ-123 | ..." commit subjects.
//
// Posting, and why this design (verified against @opencode/cli 2.4.2 types and binary):
//   - The plugin API has no "call an MCP tool" method: ctx.mcp is only list() + a config transform. MCP tools are
//     registered as ordinary tools (namespace = server), so ctx.tool.list() returns them with an execute(), but each
//     Jira MCP server has its own tool name and input schema (jira_add_comment {issue_key, comment} vs
//     addCommentToJiraIssue {cloudId, issueIdOrKey, commentBody} ...), and calling another tool's execute from a
//     plugin is undocumented. So the plugin does not guess: after you confirm, the agent posts the approved text
//     with YOUR Jira MCP tool (it knows that tool's schema), and the REST API is the fallback.
//   - REST fallback: JIRA_BASE_URL + JIRA_API_TOKEN (+ JIRA_EMAIL for Cloud). *.atlassian.net -> REST v3 with an
//     Atlassian Document Format body; otherwise Server/Data Center REST v2 with wiki markup and a Bearer PAT
//     (Basic user:password when JIRA_EMAIL/JIRA_USERNAME is set). JIRA_API_VERSION=2|3 overrides.
//   - Confirmation: /jira-comment shows the preview and writes a one-shot approval (30 min) only after "Post".
//     jira_comment {action:"post"} without such an approval asks you through ctx.permission.assert; this plugin's
//     permission "evaluate" hook forces "ask" for that action even when your rules say allow (deny still wins).
//
// Config: OPENCODE_JIRA_TRANSPORT auto|mcp|rest (default auto: rest when configured and no Jira MCP tool is
//         registered, else mcp)  OPENCODE_JIRA_TEMPLATE (comment template, default <config>/jira-comment-template.md)
//         OPENCODE_JIRA_BASE (git base ref; default origin/HEAD, origin/main, ...)  OPENCODE_JIRA_DIR (data folder)

import { PLUGIN_ID, buildDraft, restConfig, postComment, createApproval, readApproval, consumeApproval, logPosted, normalizeTicket, jiraMcpTools, templatePath, chooseTransport, mcpInstruction } from "./shared.js"
export { chooseTransport, mcpInstruction }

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

const TOOL_NAMES = ["jira_comment"]
const PERMISSION_ACTION = "jira_comment.post"

export function defineTools({ env = process.env, cwd = () => process.cwd(), listTools = async () => [], assert } = {}) {
  const mcp = async () => {
    try {
      return jiraMcpTools(await listTools())
    } catch {
      return []
    }
  }
  return [
    {
      name: "jira_comment",
      description:
        "Jira progress comment for the ticket of this branch: a short changelog with Done / Not done (remaining) / Commits / Notes, built from this session's todo-tracker tasks and the branch's git commits and diff stat. action=preview (default) only returns the draft: show it to the user. action=post asks the user for approval first and then posts (or tells you to post the approved text with the Jira MCP tool); with approval_id from the /jira-comment dialog it posts that approved text. Never post without the user's approval. Ticket: argument, else from the branch name (pkr/PROJ-123).",
      input: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["preview", "post"], description: "Default preview." },
          ticket: { type: "string", description: "Jira key like PROJ-123. Default: from the branch name or commits." },
          done: { type: "array", items: { type: "string" }, description: "Extra finished items to list under Done." },
          remaining: { type: "array", items: { type: "string" }, description: "Extra open items to list under Not done / remaining." },
          notes: { type: "array", items: { type: "string" }, description: "Short notes (risks, decisions, blockers)." },
          transport: { type: "string", enum: ["auto", "mcp", "rest"], description: "How to post. Default auto." },
          approval_id: { type: "string", description: "Approval id from the /jira-comment dialog; posts exactly that approved text." },
        },
        additionalProperties: false,
      },
      async execute(input, context) {
        const action = input?.action === "post" ? "post" : "preview"
        const tools = await mcp()
        const rest = restConfig(env)

        // 1) a comment the user already approved in /jira-comment
        if (input?.approval_id) {
          const r = readApproval(input.approval_id, env)
          if (!r.ok) return { content: `Not posted: ${r.error}.` }
          const a = r.approval
          // the approved text was meant for the agent's MCP tool; this path is the REST fallback for it
          if (!rest.ok) return { content: `Not posted: Jira REST is not configured (set ${rest.missing.join(", ")}). Post the approved text with your Jira MCP tool instead, or report that no Jira tool is available:\n\n${mcpInstruction({ ticket: a.ticket, markdown: a.markdown, approvalID: a.id, mcpTools: tools })}` }
          const res = await postComment({ ticket: a.ticket, markdown: a.markdown, env })
          if (res.ok) {
            consumeApproval(a.id, env)
            logPosted({ ticket: a.ticket, via: "rest", url: res.url, sessionID: context?.sessionID }, env)
            return { content: `Posted to ${a.ticket}: ${res.url}` }
          }
          return { content: `Not posted to ${a.ticket}: ${res.error}` }
        }

        const draft = buildDraft({ sessionID: context?.sessionID, cwd: cwd(), ticket: input?.ticket, extra: { done: input?.done, remaining: input?.remaining, notes: input?.notes }, env })
        if (input?.ticket && !normalizeTicket(input.ticket)) return { content: `"${input.ticket}" is not a Jira key like PROJ-123.` }
        const via = chooseTransport({ wanted: input?.transport, env, mcpTools: tools })
        const status = [
          `ticket: ${draft.ticket || "unknown"}${draft.git.branch ? ` · branch ${draft.git.branch}` : ""}${draft.git.base ? ` · base ${draft.git.base}` : ""} · tasks ${draft.todos} · commits ${draft.git.commits.length}`,
          `posting: ${via === "rest" ? `Jira REST v${rest.version} (${rest.baseUrl})` : `the agent's Jira MCP tool${tools.length ? ` (${tools.join(", ")})` : ""}`}${rest.ok ? "" : ` · REST fallback off (set ${rest.missing.join(", ")})`}`,
          `template: ${templatePath(env)}`,
        ].join("\n")
        if (draft.error) return { content: `${draft.error}\n\n${status}` }
        if (action === "preview") return { content: `Draft Jira comment for ${draft.ticket} (NOT posted; show it to the user and post only after they approve, with action=post or /jira-comment):\n\n${draft.markdown}\n---\n${status}` }

        // 2) post: ask the user first, always
        if (typeof assert !== "function") return { content: `Not posted: this OpenCode build cannot ask for approval from a plugin. Ask the user to run /jira-comment ${draft.ticket}.` }
        try {
          await assert({
            sessionID: context.sessionID,
            agent: context.agent,
            action: PERMISSION_ACTION,
            resources: [draft.ticket],
            save: [],
            metadata: { ticket: draft.ticket, comment: draft.markdown },
            ...(context.messageID && context.id ? { source: { type: "tool", messageID: context.messageID, id: context.id } } : {}),
          })
        } catch (e) {
          // a plain rejection must end the step: rethrow, as the plugin API asks
          // deny rule / rejection with feedback -> Tool.Error with the reason; plain rejection -> rethrow (ends the step)
          if (e?._tag === "Tool.Error") return { content: `Not posted: ${e.message || "the user did not approve"}.` }
          throw e
        }
        if (via === "rest") {
          const res = await postComment({ ticket: draft.ticket, markdown: draft.markdown, env })
          if (res.ok) {
            logPosted({ ticket: draft.ticket, via: "rest", url: res.url, sessionID: context?.sessionID }, env)
            return { content: `Posted to ${draft.ticket}: ${res.url}\n\n${draft.markdown}` }
          }
          return { content: `Not posted to ${draft.ticket}: ${res.error}` }
        }
        const id = createApproval({ ticket: draft.ticket, markdown: draft.markdown, sessionID: context?.sessionID }, env)
        return { content: `The user approved this comment.\n\n${mcpInstruction({ ticket: draft.ticket, markdown: draft.markdown, approvalID: id, mcpTools: tools, restOk: rest.ok })}` }
      },
    },
  ]
}

/** Permission evaluate hook: always ask for our action (deny still wins) and show the comment in the prompt. */
export function evaluateHook(event) {
  if (!event || event.action !== PERMISSION_ACTION) return
  if (event.effect !== "deny") event.effect = "ask"
  const c = event.metadata?.comment
  if (typeof c === "string" && !event.message) event.message = `Post this comment to ${event.resources?.[0] || "Jira"}?\n\n${c.length > 1500 ? c.slice(0, 1499) + "…" : c}`
}

export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    const env = process.env
    const cwd = () => ctx?.location?.directory || process.cwd()
    const tools = defineTools({
      env,
      cwd,
      listTools: () => (ctx.tool?.list ? ctx.tool.list() : []),
      assert: ctx.permission?.assert ? (input) => ctx.permission.assert(input) : undefined,
    })
    await ctx.tool.transform((editor) => {
      for (const tool of gateTools(PLUGIN_ID, tools)) editor.add({ ...tool, options: { codemode: false } })
    })
    await ctx.session.hook("context", async (event) => {
      if (!pluginEnabled(PLUGIN_ID)) hideTools(event, TOOL_NAMES)
    })
    if (ctx.permission?.hook) await ctx.permission.hook("evaluate", async (event) => evaluateHook(event))
  },
}
