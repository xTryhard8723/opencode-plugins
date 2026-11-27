// Sidebar panel for opencode-todo-tracker. OpenCode's TUI compiles .jsx files with its built-in Solid (OpenTUI)
// transform, so this needs no build step. Rendered into the "sidebar.content" slot by tui.js.

const pick = (...xs) => xs.find((x) => x !== undefined && x !== null)

export function TodoPanel(props) {
  const theme = () => props.theme || {}
  const view = () => props.view(props.sessionID)
  const color = (status) => {
    const t = theme().text || {}
    if (status === "in_progress") return pick(t.feedback?.warning?.base, t.base)
    if (status === "done") return pick(t.feedback?.success?.base, t.muted)
    if (status === "cancelled") return pick(t.faint, t.muted)
    return pick(t.muted, t.base)
  }
  return (
    <box flexDirection="column">
      {view() && view().total + view().code > 0 ? (
        <box flexDirection="column" paddingTop={1}>
          <text fg={pick(theme().text?.base)}>
            <b>Tasks</b> {view().total ? `${view().done}/${view().total} ${view().bar} ${view().pct}%` : ""}
          </text>
          {view().items.map((it) => (
            <box flexDirection="row" gap={0}>
              <text flexShrink={0} fg={color(it.status)}>{`${it.icon} `}</text>
              <box flexDirection="column" flexGrow={1}>
                <text wrapMode="word" fg={color(it.status)}>
                  {it.content}
                </text>
                {it.assignee ? <text fg={pick(theme().text?.faint, theme().text?.muted)}>{`↳ ${it.assignee}`}</text> : null}
              </box>
            </box>
          ))}
          {view().code ? <text fg={pick(theme().text?.muted)}>{`+ ${view().code} TODO/FIXME noticed (/todos)`}</text> : null}
        </box>
      ) : null}
    </box>
  )
}
