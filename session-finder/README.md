# session-finder

Search your past OpenCode sessions and see where you worked on what, for **OpenCode 2.x**.
No dependencies, no LLM calls: a small local full-text index of your sessions.

Install the folder (three runtime files) and restart OpenCode once:

```powershell
$dest = Join-Path $HOME ".config\opencode\plugins\session-finder"
New-Item -ItemType Directory -Force -Path $dest | Out-Null
foreach ($f in "server.js","shared.js","tui.js") { Copy-Item "$env:TEMP\opencode-plugins\session-finder\$f" $dest }
opencode service restart
```

```bash
mkdir -p ~/.config/opencode/plugins/session-finder
cp /tmp/opencode-plugins/session-finder/{server.js,shared.js,tui.js} ~/.config/opencode/plugins/session-finder/
opencode service restart
```

(`install.ps1` in the repo root does the same and never overwrites an existing folder.)

## `/find` (TUI)

One slash command (also in `ctrl+p` → *Find session*):

| you type | what happens |
|---|---|
| `/find` | asks **All sessions** or **Current session**, then the words |
| `/find upload timeout` | searches all past sessions in every project (same as `/find --all upload timeout`) |
| `/find --current upload` | searches the messages of the session that is open now |

**All sessions** lists the matches best first: session title, a snippet of the matching message (`you:` / `agent:` /
`summary:` / `files:`), the date and the folder. Typing in the dialog searches again over all sessions.

- **enter** opens the session (focuses its tab when session tabs are on; works across projects).
- **ctrl+y** adds a short summary of that session to the session you are in. It shows as a pending
  `◈ session-finder: <title>` item and is sent together with your next message; it does not start the model by itself.

**Current session** lists the matching messages with their time; enter shows the whole message.

Search rules: case and diacritics are ignored (`prihlaseni` finds `přihlášení`), every word must match,
`"quoted phrases"` stay together, matches in the title, first prompt and file names weigh most, newer sessions win
ties. Subagent child sessions and the session you are in are left out.

## Tools for the agent

| tool | what it does |
|---|---|
| `session_search` | `query`, `scope`: `all` (default, every project) · `current` (this session's own messages) · `project` (this project's past sessions), `limit`, `include_subagents`. Returns ids, titles, dates, folders and a snippet. |
| `session_summary` | `sessionID` → title, folder, dates, first and later requests, compaction summary, files touched, the agent's last reply. |

## What runs automatically

- **Background index.** About 8 s after start, and whenever a session goes idle, the changed sessions are re-read
  into `~/.local/share/opencode/session-finder/index.json` (newest 400 sessions). Only sessions whose `updated` time
  changed are read again.
- **Recall hint.** When your prompt refers to earlier work ("last time", "previous session", "where did we",
  "minule", "kde jsem řešil", "jak jsme to řešili"), the model gets one line saying `session_search` exists. Nothing
  otherwise.

Switch it all off with `/pm` (soft toggle) or `OPENCODE_SESSION_FINDER_AUTO=off` (tools and `/find` stay).

| setting | default |
|---|---|
| `OPENCODE_SESSION_FINDER_AUTO` | `on` |
| `OPENCODE_SESSION_FINDER_MAX` | `400` newest sessions in the index |
| `OPENCODE_SESSION_FINDER_DIR` | `<XDG_DATA_HOME or ~/.local/share>/opencode/session-finder` |

## How it reads sessions (verified in `@opencode/cli` 2.4.2)

- `session.list({ limit, order: "desc", cursor })` lists sessions of **all** projects, paged by cursor. Its own
  `search` parameter matches titles only, which is why this plugin keeps its own index of the message text.
- The **TUI** reads the full history with `client.message.list({ sessionID, limit, order, cursor })`.
- The **server plugin API** only has `session.context({ sessionID })`: the messages after the last compaction plus the
  compaction summary. Documents built that way are marked and replaced by full ones the next time `/find` runs (or
  12 s after the TUI starts). `session_summary` says when only the post-compaction part was available.
- ctrl+y uses `client.session.synthetic({ sessionID, text, delivery: "steer", resume: false })`. With
  `delivery: "queue"` OpenCode delivers it *after* your next turn and starts one more model turn for it, so
  `steer` is used.
- OpenCode 2.4.2 also has an experimental built-in SQLite full-text index (`sqlite_fts` flag, off by default) with
  `opencode.session.search`/`read` tools. This plugin does not depend on it and does not open `opencode.db`.

## Files

`server.js` (tools, background indexing, recall hint), `shared.js` (index, search, summaries), `tui.js` (`/find`),
`test.mjs` (`node test.mjs` or `bun test.mjs`).
