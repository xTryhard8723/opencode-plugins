# stash-session

Park unfinished work and come back to it later, for **OpenCode 2.x**. `/park` puts the current changes, the
session's tasks, the branch and a short note aside; `/resume` brings them back. No dependencies, no build step.

```text
/park PROJ-123 login form
  → Parked "PROJ-123 login form" on branch pkr/PROJ-123. Stashed 3 changed and 1 untracked file(s) as stash@{0}
    ("opencode-park: PROJ-123 login form [p20261130-142501-k3fz]"); the working tree is now clean. Saved 4 task(s).

/resume login
  → Switched to branch pkr/PROJ-123. Restored 3 changed and 1 untracked file(s). Dropped the stash entry.
    Restored 4 task(s). Note: form done, API call still missing
```

Install the folder (three files) and restart OpenCode once. These commands copy nothing over files you already
have (or use `install.ps1` in the repo root, which also never overwrites):

```powershell
$dest = Join-Path $HOME ".config\opencode\plugins\stash-session"
New-Item -ItemType Directory -Force -Path $dest | Out-Null
foreach ($f in "server.js","shared.js","tui.js") { $t = Join-Path $dest $f; if (-not (Test-Path $t)) { Copy-Item "$env:TEMP\opencode-plugins\stash-session\$f" $t } }
opencode service restart
```

```bash
mkdir -p ~/.config/opencode/plugins/stash-session
cp -n /tmp/opencode-plugins/stash-session/{server.js,shared.js,tui.js} ~/.config/opencode/plugins/stash-session/
opencode service restart
```

Needs `git` on `PATH` (Git for Windows is fine). Works together with [todo-tracker](../todo-tracker/README.md) for
the tasks; without it, only the files, branch and note are parked.

## What you get

- **`/park [name]`** (also `ctrl+p` → *Park work*): asks for a short note (prefilled from the task list: what is in
  progress, what is next; `esc` cancels), then
  - `git stash push --include-untracked -m "opencode-park: <name> [<id>]"`: all uncommitted changes **including new
    files**; the working tree is clean afterwards. Ignored files (`.gitignore`) are not touched.
  - copies the session's todo-tracker tasks, and saves the session id, branch, commit and note.
  - Name defaults to the session title or the branch.
- **`/resume [name]`** (also `ctrl+p` → *Resume parked work*): a picker of parked work (this project first; `ctrl+x`
  removes an item from the list but **keeps its git stash**). `/resume login` resumes the first match directly.
  Then:
  1. *Uncommitted changes in the way?* → **Park the current changes first** (recommended, they become a new parked
     item), apply on top of them, or cancel.
  2. *On another branch?* → **switch to the parked branch** (recommended) or apply on the current one. If the
     branch was deleted, you can apply on the current branch.
  3. *Parked in another session?* → **continue in the original session** (tasks go back there and the TUI jumps to
     it) or continue in the current one.
  4. Files are restored, the stash entry is dropped (only after a clean apply), and the tasks are merged.

> **`/resume` and the built-in `/sessions`:** OpenCode 2.4.2's own `/sessions` command has `resume` as an alias,
> so the slash popup shows **two** `/resume` rows: *Switch session* (built-in) and *Pick parked work…* (this plugin).
> - `/resume <name>` + enter always runs this plugin.
> - Plain `/resume` + enter runs whichever row is highlighted, which is the built-in one first. Press ↓ to pick
>   *Pick parked work…*, then enter twice. `ctrl+p` → *Resume parked work* also works.

## What the agent gets

| tool | what it does |
|---|---|
| `session_park` | park the work (`name`, `note` optional) |
| `session_resume` | resume by id, number or name (`branch: original\|current`, `parkFirst`, `force`, `todos`); tasks go into the agent's current session |
| `session_parked_list` | list parked work with branch, files, tasks, note, age (`all: true` includes resumed/removed) |
| `session_park_discard` | remove an item from the list (git stash kept). Needs `confirm: true` **and** your approval in OpenCode's permission prompt |

While something is parked for the current project or session, each model request gets one short
`<stash-session parked="N">` line, so the agent can tell you what is left. It is told to resume only when you ask.
Switch the line off with `OPENCODE_PARK_HINT=off`. Use `/pm` to switch the whole plugin off.

## Never losing work

- Resuming uses `git stash apply <sha>` and **drops the stash only after a clean apply**.
- On a **conflict** the stash is kept and the item shows ⚠ *CONFLICT*. Resolve the files and `git add` them, then
  `/resume` the same item again. That drops the stash and restores the tasks.
- Before anything is applied, it checks:
  - the working tree is clean, unless you chose "apply on top";
  - no unmerged files;
  - no merge, rebase, cherry-pick or revert in progress;
  - none of the stash's untracked files already exist. Git would otherwise apply the tracked half and then fail
    on the untracked half.

  If a check fails, nothing is changed.
- Parking refuses during a merge, rebase, cherry-pick or revert, or with unmerged files. Nothing is stashed or
  saved then.
- Not a git repository, or no commit yet: no stash. The tasks, note and session are still parked, and your files
  stay as they are.
- Records are created with exclusive create (`wx`), so an existing file is never replaced.
- Tasks are merged into the target session: existing tasks stay, and tasks with the same text are skipped. A broken
  todo-tracker file is left alone and reported.
- `ctrl+x` and `session_park_discard` only hide the item from the list. Its stash stays in `git stash list` under
  `opencode-park: …`.

## Settings

| variable | default | |
|---|---|---|
| `OPENCODE_PARK_HINT` | `on` | the `<stash-session>` line in model requests |
| `OPENCODE_PARK_DISCARD_ASK` | `on` | `session_park_discard` always asks for approval (an "allow" rule becomes "ask"; "deny" stays). With `opencode --auto`, OpenCode skips all approvals, this one too; then only `confirm: true` remains |
| `OPENCODE_PARK_DIR` | `~/.local/share/opencode/stash-session` | one JSON per parked item |
| `OPENCODE_PARK_GIT` | `git` | git executable |
| `OPENCODE_TODO_DIR` / `XDG_DATA_HOME` | as todo-tracker | where the tasks are read and restored |

## OpenCode 2.4.2 APIs used

All verified in the `@opencode/plugin` 2.4.2 types. The slash parsing and the permission behaviour were checked in
the 2.4.2 binary.

- **Server:**
  - `ctx.tool.transform` (tools)
  - `ctx.session.hook("context")` (the hint line and the `/pm` soft toggle)
  - `ctx.session.get({ sessionID })` (the session's directory and title)
  - `ctx.permission.assert` + `ctx.permission.hook("evaluate")` (approval for discard)
- **TUI:**
  - `ctx.keymap.layer` with `slash: { name, arguments: true }` (`/park my name` → `run("my name")`)
  - `ctx.ui.dialog.prompt / select / confirm / alert`, `ctx.ui.toast.show`
  - `ctx.ui.router.current()` and `ctx.ui.router.navigate({ type: "session", sessionID })` (session switch)
  - `ctx.data.session.get`, `ctx.client.session.get`, `ctx.data.location.default()`
- **git:** runs with `child_process.execFile` (argument list, no shell, `windowsHide`) in the TUI and server
  processes. The TUI must run on the machine that has the repository; that is the normal local setup.

Tests: `node stash-session/test.mjs` / `bun stash-session/test.mjs`. They use real git repositories in a temp folder.
