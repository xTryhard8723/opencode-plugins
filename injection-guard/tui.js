// opencode-injection-guard (TUI side): shows the guard's approval question and sends your answer back.
//
// The server side (server.js) raises a real OpenCode question form for a gated call and waits for its reply.
// The 2.4.2 TUI does not draw question forms that a plugin raises from a hook, so this part listens for them
// (ctx.data.on("form.created"), recognised by the header below), shows a dialog with everything the guard
// found, and replies to the form (ctx.data.session.form.reply). No slash command.
//
//   1. details dialog: the untrusted source, the suspicious parts, the exact action (enter or esc continues).
//   2. decision: "Block" (pre-selected), "Run once" or "Trust this session" (until new untrusted content is
//      read). esc = block. Enter, enter = block.
//
// TUI contract used (from @opencode/plugin/tui 2.4.2 types): ctx.data.on(type, handler),
// ctx.data.session.form.reply({ sessionID, formID, answer }), ctx.ui.dialog.alert({ title, message }),
// ctx.ui.dialog.select({ title, options }).

// Must match server.js (checked by test.mjs).
export const QUESTION_HEADER = "Untrusted content: run this?"
export const ANSWER_NO = "No, block it"
export const ANSWER_ONCE = "Yes, run once"
export const ANSWER_TRUST = "Yes, trust session"

/** Is this form one of the guard's questions? Returns the question field or undefined. */
export function guardField(form) {
  if (form?.metadata?.kind !== "question") return undefined
  const f = Array.isArray(form.fields) ? form.fields[0] : undefined
  if (!f || f.title !== QUESTION_HEADER || typeof f.description !== "string") return undefined
  return f
}

/** Short one-line form of the action, for the select dialog title. */
export function actionLine(text) {
  const lines = String(text || "").split("\n")
  const i = lines.findIndex((l) => l.startsWith("The agent now wants to run"))
  const a = (i >= 0 ? lines[i + 1] : "")?.trim() || "this action"
  return a.length > 70 ? a.slice(0, 67) + "..." : a
}

/**
 * Two dialogs: the details (alert; enter or esc just continue), then the decision (select; "Block" is first and
 * pre-selected, esc = block). Returns the answer label. Never throws; anything unexpected is a block.
 * (A confirm dialog is not used: in 2.4.2 its esc returns the same value as its second button.)
 */
export async function askUser(dialog, text) {
  try {
    await dialog.alert({ title: "Injection guard: did YOU ask for this?", message: text })
    const choice = await dialog.select({
      title: `Run ${actionLine(text)}?`,
      current: ANSWER_NO,
      options: [
        { title: "Block", value: ANSWER_NO, description: "Fail this call; the agent is told you declined." },
        { title: "Run once", value: ANSWER_ONCE, description: "Allow only this call; ask again next time." },
        { title: "Trust this session", value: ANSWER_TRUST, description: "Allow it and stop asking until new untrusted content is read." },
      ],
    })
    return choice === ANSWER_ONCE || choice === ANSWER_TRUST ? choice : ANSWER_NO
  } catch {
    return ANSWER_NO
  }
}

export default {
  id: "injection-guard-tui",
  setup(ctx) {
    let chain = Promise.resolve() // one dialog at a time
    const seen = new Set()
    ctx.data.on("form.created", (event) => {
      const form = event?.data?.form
      const field = guardField(form)
      if (!field || seen.has(form.id)) return
      seen.add(form.id)
      if (seen.size > 200) seen.delete(seen.values().next().value)
      chain = chain.then(async () => {
        const answer = await askUser(ctx.ui.dialog, field.description)
        try {
          await ctx.data.session.form.reply({ sessionID: form.sessionID, formID: form.id, answer: { [field.key || "q0"]: answer } })
        } catch (error) {
          // already answered elsewhere, timed out or cancelled: nothing to do
          ctx.ui.toast?.show?.({ variant: "warning", title: "Injection guard", message: `Answer not delivered: ${String(error?.message ?? error).slice(0, 160)}` })
        }
      })
    })
  },
}
