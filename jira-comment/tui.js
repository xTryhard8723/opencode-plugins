// opencode-jira-comment (TUI side): /jira-comment [TICKET] [note]
//
//   1. builds the draft (todo-tracker tasks of the open session + the branch's commits and diff stat)
//   2. shows it in a preview dialog: "Post" or "Cancel" (nothing is sent before "Post")
//   3. "Post" -> REST: posted directly, a toast shows the link or the exact error
//              -> MCP:  a one-shot approval is written and the session gets a prompt asking the agent to post exactly
//                       that text with your Jira MCP tool (fallback: jira_comment {approval_id} over REST)
//   Anything after the ticket is added as a note: /jira-comment PROJ-123 waiting for review from the API team
//
// TUI contract used (from @opencode/plugin/tui 2.4.2 types): ctx.keymap.layer({ commands: [{ slash: { name,
// arguments: true }, run(input) }] }), ctx.ui.router.current(), ctx.ui.dialog.confirm/alert/prompt, ctx.ui.toast.show,
// ctx.data.session.get(id).location.directory, ctx.data.location.mcp.server.list(), ctx.client.session.prompt.

import { PLUGIN_ID, parseArgs, buildDraft, restConfig, postComment, createApproval, logPosted, chooseTransport, mcpInstruction, templatePath, normalizeTicket, pluginOn } from "./shared.js"


/** Connected MCP servers that look like Jira (the TUI sees servers, not tools). */
export function jiraServers(servers) {
  return (Array.isArray(servers) ? servers : []).filter((s) => /jira|atlassian/i.test(`${s?.name ?? ""} ${s?.title ?? ""}`) && (s?.status?.status ?? s?.status) === "connected").map((s) => s.name)
}

/** Preview dialog text: the comment, then where it goes and where the template lives. */
export function previewMessage({ markdown, via, rest, servers, env = process.env }) {
  const target = via === "rest" ? `Jira REST v${rest.version} · ${rest.baseUrl}` : `the agent's Jira MCP tool${servers.length ? ` (${servers.join(", ")})` : ""}${rest.ok ? " · REST fallback on" : ""}`
  return `${markdown.trim()}\n\n────────\nPost via: ${target}\nTemplate: ${templatePath(env)}`
}

export function createJiraCommand(ctx, { env = process.env, fetchImpl } = {}) {
  const currentSession = () => {
    try {
      const r = ctx.ui.router.current()
      return r?.type === "session" ? r.sessionID : undefined
    } catch {
      return undefined
    }
  }
  const directoryOf = (sessionID) => {
    try {
      return ctx.data?.session?.get?.(sessionID)?.location?.directory || ctx.location?.directory || ctx.data?.location?.default?.()?.directory || process.cwd()
    } catch {
      return process.cwd()
    }
  }
  const servers = () => {
    try {
      return jiraServers(ctx.data?.location?.mcp?.server?.list?.() || [])
    } catch {
      return []
    }
  }

  async function run(input, sessionID = currentSession()) {
    if (!pluginOn(env)) return ctx.ui.dialog.alert({ title: "Jira comment", message: "jira-comment is switched off in the plugin manager (/pm)." })
    if (!sessionID) return ctx.ui.dialog.alert({ title: "Jira comment", message: "Open a session first: the comment is built from that session's tasks and its branch." })
    let { ticket, note } = parseArgs(input)
    let draft = buildDraft({ sessionID, cwd: directoryOf(sessionID), ticket, extra: { notes: note ? [note] : [] }, env })
    if (!draft.ticket) {
      const typed = await ctx.ui.dialog.prompt({ title: "Jira comment", description: `${draft.error}\nJira key:`, placeholder: "PROJ-123" })
      if (typed === undefined) return
      ticket = normalizeTicket(typed)
      if (!ticket) return ctx.ui.dialog.alert({ title: "Jira comment", message: `"${typed}" is not a Jira key like PROJ-123.` })
      draft = buildDraft({ sessionID, cwd: directoryOf(sessionID), ticket, extra: { notes: note ? [note] : [] }, env })
    }
    if (draft.error) return ctx.ui.dialog.alert({ title: `Jira comment · ${draft.ticket || "?"}`, message: draft.error })

    const rest = restConfig(env)
    const srv = servers()
    const via = chooseTransport({ env, mcpTools: srv })
    const ok = await ctx.ui.dialog.confirm({
      title: `Jira comment · ${draft.ticket} · preview`,
      message: previewMessage({ markdown: draft.markdown, via, rest, servers: srv, env }),
      label: { confirm: "Post", cancel: "Cancel" },
    })
    if (ok !== true) {
      ctx.ui.toast.show({ variant: "info", title: "Jira comment", message: "Cancelled, nothing was posted." })
      return { posted: false }
    }

    if (via === "rest") {
      const res = await postComment({ ticket: draft.ticket, markdown: draft.markdown, env, ...(fetchImpl ? { fetchImpl } : {}) })
      if (res.ok) {
        logPosted({ ticket: draft.ticket, via: "rest", url: res.url, sessionID }, env)
        ctx.ui.toast.show({ variant: "success", title: `Jira · ${draft.ticket}`, message: `Comment posted: ${res.url}`, duration: 8000 })
      } else {
        await ctx.ui.dialog.alert({ title: `Jira · ${draft.ticket}: not posted`, message: res.error })
      }
      return { posted: res.ok, via, result: res }
    }

    const approvalID = createApproval({ ticket: draft.ticket, markdown: draft.markdown, sessionID }, env)
    const text = mcpInstruction({ ticket: draft.ticket, markdown: draft.markdown, approvalID, mcpTools: [], restOk: rest.ok })
    try {
      await ctx.client.session.prompt({ sessionID, text })
      ctx.ui.toast.show({ variant: "info", title: `Jira · ${draft.ticket}`, message: "Approved. The agent is posting it with your Jira MCP tool." })
      return { posted: "sent-to-agent", via, approvalID }
    } catch (e) {
      await ctx.ui.dialog.alert({ title: `Jira · ${draft.ticket}: not posted`, message: `Could not hand the comment to the agent: ${e?.message ?? e}` })
      return { posted: false, via, error: String(e?.message ?? e) }
    }
  }
  return { run }
}

export default {
  id: `${PLUGIN_ID}-tui`,
  async setup(ctx) {
    const cmd = createJiraCommand(ctx)
    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "jira-comment.post",
          title: "Jira comment",
          description: "Preview and post a progress comment (done / remaining) to the Jira ticket of this branch",
          group: "Session",
          palette: true,
          slash: { name: "jira-comment", arguments: true },
          run(input) {
            cmd.run(input).catch((e) => ctx.ui.toast.show({ variant: "error", title: "Jira comment", message: String(e?.message ?? e) }))
          },
        },
      ],
    }))
  },
}
