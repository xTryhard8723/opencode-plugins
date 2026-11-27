# todo-tracker

A live task list for every session, for **OpenCode 2.x**: the agent plans the work as tasks, you watch them move
from ○ pending to ▶ in progress to ✓ done in the **session sidebar**, and the agent is reminded not to say "done"
while tasks are still open. No dependencies, no build step.

```text
Tasks 1/4 ██░░░░░░ 25%
✓ Explore the WCF contracts
  ↳ subagent:explore
▶ Implement the service fix
  ↳ subagent:general
▶ Build and verify
○ Review the diff
```

Install the folder (all four files) and restart OpenCode once:

```powershell
$dest = Join-Path $HOME ".config\opencode\plugins\todo-tracker"
New-Item -ItemType Directory -Force -Path $dest | Out-Null
foreach ($f in "server.js","shared.js","tui.js","panel.jsx") { Copy-Item "$env:TEMP\opencode-plugins\todo-tracker\$f" $dest -Force }
opencode service restart
```

```bash
mkdir -p ~/.config/opencode/plugins/todo-tracker
cp /tmp/opencode-plugins/todo-tracker/{server.js,shared.js,tui.js,panel.jsx} ~/.config/opencode/plugins/todo-tracker/
opencode service restart
```

## What you see

- **Sidebar panel** (right side of a session, when the terminal is wide enough): progress bar and every task with
  its status and assignee. Updates within about a second of any change. Hidden when there are no tasks or when the
  plugin is off in `/pm`.
- **`/todos`** (also `/tasks`, `ctrl+p` → *Tasks*): the full list including TODO/FIXME noticed in code. Enter cycles a
  task pending → in progress → done → pending; `ctrl+d` marks it done, `ctrl+x` cancels it.

## What the agent gets

| tool | what it does |
|---|---|
| `todo_set` | create or replace the checklist (`mode: "append"` adds); ids T1, T2, ... stay stable for tasks with the same text |
| `todo_update` | set `status` (`pending` / `in_progress` / `done` / `cancelled`), `assignee`, `note`; one task or a batch in `updates`; refer to tasks by id, position or text |
| `todo_list` | the table with ✓ ▶ ○ ✗ icons and a progress bar |

Automatic (switch off with `OPENCODE_TODO_AUTO=off`):
- **Reminder:** while any task is pending or in progress, each model request gets a compact `<todo-tracker>` block
  with the open tasks and the rule not to report the work as finished. Nothing is added once everything is done.
- **Subagents:** when the agent calls the built-in `subagent` tool and mentions a task id (`T3`) in the description
  or prompt, T3 becomes in progress with assignee `subagent:<agent>`.
- **TODO / FIXME / HACK / XXX** comments that an edit *introduces* are listed as "noticed in code" (not blocking; also
  shown in the reminder as one line). They disappear once the comment is gone. `OPENCODE_TODO_SCAN=off` disables it.

State: `~/.local/share/opencode/todo-tracker/<sessionID>.json` (per session, survives restarts;
`OPENCODE_TODO_DIR` moves it).

## OpenCode's native todo list (verified in 2.4.2)

OpenCode 2.4.2 ships an **experimental** `todowrite` tool, **off by default** (enable with `"experimental": { "todo": true }`
or `OPENCODE_FLAGS=todo`). Its sidebar section shows the list from the latest `todowrite` call. There is no `todoread`
tool and no plugin API to write that list. This plugin therefore has its own tools (`todo_set`, `todo_update`,
`todo_list` — no name collision) and its own sidebar panel, and if you turn the native tool on, every `todowrite`
call is mirrored into this tracker so the reminder still works.

Switch it on/off live with `/pm` (soft toggle). Tests: `bun todo-tracker/test.mjs` / `node todo-tracker/test.mjs`.
