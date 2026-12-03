# opencode-plugins

Repository: <https://github.com/xTryhard8723/opencode-plugins>

Thirteen drop-in **OpenCode 2.x** plugins in one repo. Six are a single `.js` file; the other seven (plugin manager, notify, todo-tracker, jira-comment, stash-session, session-finder and injection-guard) are small folders with a TUI part. Copy them into your plugins folder. No `npm install`, no build, no server, no API key.

They **work by themselves in the background, driven by your prompts**. Say *"najdi bug v OrderService, ukládání objednávky nefunguje"* and, before the model answers:
- repo-index has looked up the matching project, its dependents and symbols;
- memory has recalled what it knows about OrderService;
- the skill router has suggested `dotnet-debug`;
- guard is watching every command;
- injection-guard asks you before anything runs once a Jira/Confluence page or web content is in the session;
- pulse is ready to undo;
- auto-verify checks every file the agent writes, todo-tracker keeps the task list in your sidebar, and notify pings you when it is done.

Every tool can still be called by hand, and everything can be switched on or off live with **`/pm`**.

| plugin | file | what it does |
|---|---|---|
| **[memory](memory/README.md)** | `memory/memory.js` | Selective, persistent cross-session memory (SQLite + `MEMORY.md`). Tell OpenCode something once ("remember that…", "zapamatuj si, že…") and later sessions know it. |
| **[speed](speed/README.md)** | `speed/speed.js` | Smaller, faster model requests. Prunes dead weight from the outgoing history (your saved session is unchanged) and lets the agent edit by line range (`oldString: "lines:55-64"`). |
| **[guard](guard/README.md)** | `guard/guard.js` | Safety and secret shield. Blocks `rm -rf ~`, force-push to `main`, `git reset --hard`, `DROP TABLE`, hardcoded tokens in files and commands, reads of `.env`/SSH keys. Redacts secrets from tool output before the model sees them. |
| **[pulse](pulse/README.md)** | `pulse/pulse.js` | Git time-travel. Automatic checkpoint before every agent turn (tracked + untracked files), diff/restore any file or the whole tree, without touching your index, branch or stash. Pauses itself in huge repos so it never slows you down. Plus session telemetry. |
| **[repo-index](repo-index/README.md)** | `repo-index/repo-index.js` | Instant navigation for huge multi-project solutions (168+ `.csproj`, WinForms + WCF). SQLite index of projects, the dependency graph in both directions, and symbols. In a large repo every request automatically gets a `<monorepo-navigator>` block with a lookup for your prompt. |
| **[plugin manager](manager/README.md)** | `manager/` (`server.js`, `shared.js`, `tui.js`) | `/pm` in the TUI: switch any plugin on or off live, with no restart. New plugins appear automatically. Also includes the skill router, which suggests the matching skill for each prompt. |
| **[auto-verify](auto-verify/README.md)** | `auto-verify/auto-verify.js` | Checks every file right after the agent edits it: JSON/JSONC, JS/TS syntax, XML (`.csproj`, `.xaml`, `.config`), Python, and a targeted `dotnet build` of the nearest `.csproj` for `.cs`. Errors go straight into the tool result, so the model fixes them before it says "done". |
| **[notify](notify/README.md)** | `notify/` (`server.js`, `shared.js`, `tui.js`) | Windows toast / macOS / Linux notification + sound when a longer turn finishes, fails, or waits for your approval. **`/notify`** settings: on/off, mode (toast + sound, silent toast, sound only), volume, sound picker, minimum duration, test button. **`/notify-test`** self-test shows the exact result or error. |
| **[todo-tracker](todo-tracker/README.md)** | `todo-tracker/` (`server.js`, `shared.js`, `tui.js`, `panel.jsx`) | Live task list per session: ✓ done / ▶ in progress / ○ pending in a **sidebar panel** and in **`/todos`**, with a progress bar. Reminds the model not to finish while tasks are open, marks tasks handed to subagents, notices new TODO/FIXME comments. |
| **[jira-comment](jira-comment/README.md)** | `jira-comment/` (`server.js`, `shared.js`, `tui.js`) | **`/jira-comment [TICKET]`**: short changelog comment on the Jira ticket (Done / Not done / Commits / Notes) from the session's todo-tracker tasks and the branch's commits + diff stat. Preview dialog, posts only after **Post**: through your Jira MCP tool (via the agent) or the Jira REST API (Cloud v3 / Server-DC v2). |
| **[stash-session](stash-session/README.md)** | `stash-session/` (`server.js`, `shared.js`, `tui.js`) | **`/park [name]`** puts unfinished work aside: git stash incl. untracked files, the session's tasks, branch and a note. **`/resume [name]`** brings it back: switches branch, restores files (stash dropped only after a clean apply, kept on conflicts), merges the tasks, jumps to the original session. |
| **[session-finder](session-finder/README.md)** | `session-finder/` (`server.js`, `shared.js`, `tui.js`) | **`/find`**: full-text search over your past sessions. Choose all sessions or only the open one (`--all` / `--current`, or you are asked). Enter opens the session, ctrl+y adds its summary to the current one. The agent can search too, with `session_search` and `session_summary`. |
| **[injection-guard](injection-guard/README.md)** | `injection-guard/` (`server.js`, `tui.js`) | Prompt-injection gate. Once output from an untrusted source (MCP such as Jira/Confluence, web, downloads) is in the session, every side-effecting action (shell, edits, MCP writes, …) waits for **you** in a dialog that shows the source, hidden text it found (white font, HTML comments, zero-width characters) and the exact action: Block / Run once / Trust this session. The agent cannot approve itself. |

The first nine were loaded side by side in `@opencode/cli` 2.4.2: each reports `"status": "active"` in `GET /api/plugin` (manager, notify and todo-tracker with `"tui": true`), their 27 plugin tools have no name collisions with each other or with OpenCode's built-in tools, and the runs logged no errors or warnings. jira-comment, stash-session, session-finder and injection-guard (8 more tools) were tested on their own (session-finder and injection-guard also in a real TUI), not yet all thirteen together. Install any combination. They are written for Windows, macOS and Linux, but were tested on Linux only.

## What runs automatically (and how to switch it off)

| plugin | automatic, from your prompt | off switch |
|---|---|---|
| repo-index | builds/refreshes the index in the background; large repo (≥ 10 projects) → `<monorepo-navigator>` rules + lookup of your prompt; files the agent writes are re-indexed at once; tiny repo → nothing | `/pm`, `OPENCODE_REPO_INDEX_AUTO=off` |
| memory | ranked memory block; **recall** of memories matching your message; capture of "remember that…"; one-line nudge to save lasting rules/decisions | `/pm`, options `recall` / `nudge` / `autoCapture` |
| skill router (manager) | one `<skill-hint>` line when an installed skill clearly fits your prompt (Czech intents understood) | `/pm` → Features → skill-router |
| guard | checks every tool call before it runs, redacts secrets after | `/pm` (only you, not the agent), `OPENCODE_GUARD_MODE` |
| injection-guard | marks the session after untrusted output (MCP, web) and asks you in a dialog before side-effecting actions | `/pm` (only you, not the agent), `OPENCODE_INJECTION_GUARD_MODE` |
| pulse | checkpoint before the first change of each prompt; **pauses itself** in huge repos (> 5,000 files or > 20 .NET projects, or a checkpoint slower than 2 s) | `/pm`, `OPENCODE_PULSE_AUTO_CHECKPOINT=auto\|on\|off` |
| speed | prunes dead weight from every outgoing request | `/pm`, `OPENCODE_SPEED=off` |
| auto-verify | checks each file right after `write`/`edit`/`patch`; reports only failures | `/pm`, `OPENCODE_AUTOVERIFY=off`, `OPENCODE_AUTOVERIFY_DOTNET=off` |
| todo-tracker | `<todo-tracker>` reminder while tasks are open; subagent calls that mention `T3` mark it in progress; new TODO/FIXME noticed | `/pm`, `OPENCODE_TODO_AUTO=off` |
| notify | notification + sound after turns longer than 5 s, on errors, and when OpenCode waits for you | `/pm`, `/notify` |
| stash-session | one `<stash-session>` line while work is parked for this project (nothing is parked or resumed on its own) | `/pm`, `OPENCODE_PARK_HINT=off` |

All injected context is budgeted:
- the navigator is about 300 tokens;
- memory recall is at most 5 extra items;
- the skill hint is one line;
- nothing is injected when nothing matches.

## Switching plugins on and off: `/pm`

OpenCode 2.4.2 has no plugin hook into `/settings`; it is a fixed list. Its built-in `/plugins` dialog can toggle only TUI plugins. The [plugin manager](manager/README.md) adds **`/pm`** (also `ctrl+p` → *Plugin manager*): a searchable list of every plugin. Press enter to toggle a plugin live.
- **Soft toggle** is used for plugins with the plugin-manager snippet (all plugins in this repo). The change takes effect on the next request, through `~/.config/opencode/plugins-state.json`.
- **Hard toggle** is used for any other plugin. It writes the native `"-<id>"` entry into `opencode.json`, and OpenCode reloads its plugins in about 1 s.

A plugin dropped into the plugins folder shows up on its own. To make your own plugin soft-toggleable, paste [`manager/toggle-snippet.js`](manager/toggle-snippet.js) into it.

## Tools at a glance

| plugin | tools |
|---|---|
| memory | `memory_add`, `memory_search`, `memory_list`, `memory_get`, `memory_update`, `memory_forget` |
| speed | none (works through hooks; adds `lines:START-END` support to `edit`) |
| guard | `guard_status`, `guard_scan`, `guard_allow_once` |
| pulse | `pulse_checkpoint`, `pulse_checkpoints`, `pulse_diff`, `pulse_restore`, `pulse_stats` |
| repo-index | `repo_index_build`, `repo_find_project`, `repo_project_graph`, `repo_find_symbol` |
| plugin manager | `plugins_list`, `plugins_toggle` (cannot disable guard or injection-guard); TUI command `/pm` |
| auto-verify | `verify_file`, `verify_status` |
| notify | `notify_test` (self-test with diagnostics), `notify_status`; TUI commands `/notify`, `/notify-test` |
| todo-tracker | `todo_set`, `todo_update`, `todo_list`; TUI command `/todos` + sidebar panel |
| jira-comment | `jira_comment` (preview; post only after your approval); TUI command `/jira-comment` |
| stash-session | `session_park`, `session_resume`, `session_parked_list`, `session_park_discard` (asks for approval); TUI commands `/park`, `/resume` |
| session-finder | `session_search`, `session_summary`; TUI command `/find` |
| injection-guard | `injection_guard_status` (read-only); no slash command, its dialog opens by itself |

## Install

You need OpenCode 2.x. The plugins were tested with `@opencode/cli` 2.4.2.

Clone the repository (or download a Release ZIP if one is published):

```bash
gh repo clone xTryhard8723/opencode-plugins /tmp/opencode-plugins
# or: git clone https://github.com/xTryhard8723/opencode-plugins.git /tmp/opencode-plugins
```

Then copy the plugins you want into your OpenCode plugins folder. **Single-file plugins go directly into `plugins/`; folder plugins keep their own folder** (never put other plugins inside `manager/`):

```text
~/.config/opencode/plugins/            (Windows: %USERPROFILE%\.config\opencode\plugins\)
├── memory.js
├── speed.js
├── guard.js
├── pulse.js
├── repo-index.js
├── auto-verify.js
├── manager/        server.js  shared.js  tui.js
├── notify/         server.js  shared.js  tui.js
├── stash-session/  server.js  shared.js  tui.js
├── session-finder/ server.js  shared.js  tui.js
├── injection-guard/ server.js  tui.js
├── jira-comment/   server.js  shared.js  tui.js
└── todo-tracker/   server.js  shared.js  tui.js  panel.jsx
```


- every project: `~/.config/opencode/plugins/` (Windows: `%USERPROFILE%\.config\opencode\plugins\`)
- one project only: `<project>/.opencode/plugins/`

Install each plugin in **one** of the two places, not both. Restart OpenCode afterwards (`opencode service restart`, or close and reopen it).

### macOS / Linux (bash or zsh): all thirteen

```bash
D=~/.config/opencode/plugins
mkdir -p $D/manager $D/notify $D/todo-tracker $D/stash-session $D/session-finder $D/jira-comment $D/injection-guard
for p in memory speed guard pulse repo-index auto-verify; do cp /tmp/opencode-plugins/$p/$p.js $D/; done
cp /tmp/opencode-plugins/manager/{server.js,shared.js,tui.js} $D/manager/
cp /tmp/opencode-plugins/notify/{server.js,shared.js,tui.js} $D/notify/
cp /tmp/opencode-plugins/todo-tracker/{server.js,shared.js,tui.js,panel.jsx} $D/todo-tracker/
cp /tmp/opencode-plugins/stash-session/{server.js,shared.js,tui.js} $D/stash-session/
cp /tmp/opencode-plugins/session-finder/{server.js,shared.js,tui.js} $D/session-finder/
cp /tmp/opencode-plugins/jira-comment/{server.js,shared.js,tui.js} $D/jira-comment/
cp /tmp/opencode-plugins/injection-guard/{server.js,tui.js} $D/injection-guard/
opencode service restart
```

### Windows (PowerShell): all thirteen

The bundled `install.ps1` (also in the GitHub Release ZIP) copies **only missing** plugins and **never overwrites** existing files or folders, so local edits and any extra plugins you already have (for example a custom sidebar plugin) stay intact. Folder plugins are installed with runtime files only (`server.js` / `shared.js` / `tui.js`, plus `panel.jsx` for todo-tracker) — tests and READMEs are not copied into `plugins/`.

Extract the Release ZIP (or clone the repo), then:

```powershell
Set-Location path\to\opencode-plugins
# If the execution policy blocks it:
#   powershell -ExecutionPolicy Bypass -File .\install.ps1
.\install.ps1
opencode service restart
```

Preview with `.\install.ps1 -DryRun`. To install into a different OpenCode config dir or a project's `.opencode` folder, pass `-TargetRoot <path>`. Compatible with Windows PowerShell 5.1 and PowerShell 7+. The script's default target is `%USERPROFILE%\.config\opencode` (the OpenCode 2.4.2 CLI config folder, not `%APPDATA%`). If `OPENCODE_CONFIG_DIR` or `XDG_CONFIG_HOME` is set, it uses that folder instead. After a restart, use `/pm` to manage plugins, `/notify` for notification settings, `/todos` for the task list, `/park` + `/resume` to put work aside, `/find` to search past sessions, and `/jira-comment` to post a short ticket changelog.

To install only some of them on macOS/Linux, change the list in the bash snippet (`for p in guard pulse`). On Windows, `install.ps1` already skips anything you already have; to add just one plugin by hand, copy only that file or folder from the layout above.

### Troubleshooting `install.ps1` (Windows)

If the script "does nothing" or errors out, start PowerShell in the extracted package folder (the one that contains `memory\`, `notify\` and `install.ps1`) and run:

```powershell
Unblock-File .\install.ps1
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

- **"Running scripts is disabled" or "not digitally signed":** Windows blocked the file because it was downloaded (ZIP or raw file from GitHub). `Unblock-File` clears the mark; `-ExecutionPolicy Bypass -File` runs this script without changing your user policy. Then run `.\install.ps1` as usual.
- **GitHub ZIP:** Extracting `opencode-plugins-main.zip` creates an inner `opencode-plugins-main` folder. `cd` into that inner folder before running the script. The installer also looks one level down if you run it from the outer folder.
- **Do not paste** the script into PowerShell; `$PSScriptRoot` is empty then and the plugin files cannot be found. Run the `.ps1` file.
- **Double-click / "Run with PowerShell":** if something fails, the window can close before you read the error. Run it from an already-open PowerShell window instead, or use `-DryRun` first.
- **Wrong folder:** the default destination is `%USERPROFILE%\.config\opencode\plugins\`, not `%APPDATA%\opencode`. Check with `opencode debug paths`. Pass `-TargetRoot` if you want a different location.

### One project only

Run from the project root: `mkdir -p .opencode/plugins && cp /tmp/opencode-plugins/guard/guard.js .opencode/plugins/` (PowerShell: `New-Item -ItemType Directory -Force .opencode\plugins | Out-Null; Copy-Item "$env:TEMP\opencode-plugins\guard\guard.js" .opencode\plugins\`).

If you set `OPENCODE_CONFIG_DIR` or `XDG_CONFIG_HOME`, use that config folder instead of `~/.config/opencode`. On Windows, `install.ps1` already follows those variables when you omit `-TargetRoot`.

### Uninstall

Delete the `.js` file(s) (and the `manager/`, `notify/`, `todo-tracker/` folders) from the plugins folder and restart OpenCode. To switch one off temporarily, use `/pm` instead.

- Memories stay in `~/.config/opencode/memory/` until you delete that folder.
- `speed.js` and `guard.js` store nothing on disk. Switch them off for one run with `OPENCODE_SPEED=off` / `OPENCODE_GUARD_MODE=off`.
- repo-index databases live in `~/.cache/opencode/repo-index/` (Windows: `%LOCALAPPDATA%\opencode\repo-index\`); delete the folder to reset.
- The plugin manager keeps its toggle state in `~/.config/opencode/plugins-state.json`.
- notify keeps its `/notify` settings in `~/.config/opencode/notify-settings.json`; todo-tracker keeps one JSON per session in `~/.local/share/opencode/todo-tracker/`. auto-verify stores nothing.
- `pulse.js` checkpoints live inside each repository's `.git` (hidden refs plus one JSON file). The [pulse README](pulse/README.md#configuration) shows how to remove them.

## Hide OpenCode's built-in Context / MCP sidebar panels

Not a plugin, just one OpenCode setting. The Plugins dialog only hides these panels until the next restart. To hide them for good, add this to `%USERPROFILE%\.config\opencode\cli.json` on Windows or `~/.config/opencode/cli.json` on macOS/Linux, keeping anything already in that file, then restart OpenCode:

```json
{ "plugins": ["-opencode.sidebar.context", "-opencode.sidebar.mcp"] }
```

Panels from plugins (such as the todo-tracker Tasks panel) stay visible. To undo it, remove the entries again. Check that the file is still valid JSON: OpenCode silently ignores an invalid `cli.json`. Verified in a real 2.4.2 TUI on Linux, not on Windows.

Other guides in [docs/](docs/): [creating an Azure DevOps pull request with a PAT](docs/azure-devops-pull-request.md).

## What each plugin does

### memory: [full README](memory/README.md)

A single-file OpenCode 2 port of the memory model from [true-mem](https://github.com/rizal72/true-mem) (MIT). It keeps **only selected, important facts** (preferences, rules, decisions, lessons), never the whole conversation.

- **Automatic capture** of explicit phrases such as "remember that…" / "zapamatuj si, že…", plus a one-line nudge to save lasting rules and decisions stated in a prompt.
- **Automatic recall:** memories that match your latest message are added even when they did not make the always-on cut.
- **Automatic injection** of a ranked, capped `<persistent_memory>` block into every session (`session.hook("context")`). Empty memory injects nothing.
- **Storage:** `~/.config/opencode/memory/memory.db` (built-in `bun:sqlite` + FTS5) and a readable `MEMORY.md` mirror. Secrets that look like API keys or tokens are refused; near-duplicates are merged.

### speed: [full README](speed/README.md)

Context pruning inspired by [Dynamic Context Pruning](https://github.com/Tarquinen/opencode-dynamic-context-pruning) (ideas only; no DCP code) plus line-range edits ported from [OpenSlimedit](https://github.com/ASidorenkoCode/openslimedit) (MIT).

- **Dedup / stale reads / failed-input purge / trim** of old tool outputs, applied only to the outgoing request. Prompt-cache friendly batches; the 6 newest tool results are never touched.
- **Line-range edits:** `oldString: "lines:55-64"`, expanded only if the file is still byte-identical to the agent's last read.
- In the OpenCode 2.4.2 test, the last request of a long session was **63 % smaller** (OpenAI format) and **71 % smaller** (Anthropic format).

### guard: [full README](guard/README.md)

- **Blocks before execution** (`tool.hook("execute.before")`): destructive shell commands (`rm -rf /`, `~`, `$HOME`; force-push to `main`/`master`; `git reset --hard`; `git clean -fdx`; `DROP DATABASE/TABLE`; `chmod -R 777`; `mkfs`; `dd of=/dev/…`; fork bombs). Also hardcoded secrets in writes, edits, commands and Code Mode code (GitHub, GitLab, OpenAI, Anthropic, AWS, Slack, Discord, Stripe, Google, npm, PEM keys, DB URLs with real passwords), sensitive files (`.env*`, `id_rsa`, `id_ed25519`, `*.pem`, `*.key`, …), and changes to its own plugin folder or `opencode.json`.
- **Redacts after execution** (`tool.hook("execute.after")`): secrets in tool output become `[guard:redacted:<rule>]` before they reach the provider.
- **Modes:** `OPENCODE_GUARD_MODE=block|warn|off`. Bypass one call explicitly with `guard_allow_once`.

### pulse: [full README](pulse/README.md)

- **Checkpoints** are real git commits built with a temporary index and stored under `refs/opencode-pulse/`. Untracked files are included, and the worktree, index, `HEAD` and stash are untouched.
- **Automatic checkpoint** before the first file change of each prompt, so every agent turn can be undone.
- **Diff / restore** one file or the whole tree; every restore first saves a safety checkpoint.
- **Telemetry** (`pulse_stats`): tool calls, durations, errors, files modified, model requests, approximate context size.
- **Huge-repo safeguard:** automatic checkpoints pause in very large repos (`OPENCODE_PULSE_MAX_FILES` 5000, `OPENCODE_PULSE_MAX_PROJECTS` 20, `OPENCODE_PULSE_MAX_MS` 2000). Manual checkpoints always work.

### repo-index: [full README](repo-index/README.md)

- **Parses** `.sln`/`.slnx`, `.csproj`/`.fsproj`/`.vbproj` (SDK and legacy), `package.json`, `Cargo.toml` and `pyproject.toml`. Builds the `ProjectReference` graph with reverse dependents.
- **Symbols:** C# types, WCF `[ServiceContract]`/`[OperationContract]`/`[ServiceBehavior]`/`[DataContract]`, WinForms forms and user controls, methods, TS/JS exports, Python defs, and file names. Search uses SQLite FTS5 (`bun:sqlite`, with `node:sqlite` for tests).
- **Incremental** by mtime/size. On a synthetic 168-project solution: cold build 0.19 s, warm refresh 15 ms, queries under 3 ms, automatic lookup per prompt about 1 ms.

### plugin manager: [full README](manager/README.md)

- `/pm` TUI list with live toggles: soft for plugins with the snippet, hard (`"-id"` in `opencode.json`) for everything else. Plugins are auto-discovered from both plugin folders and from `GET /api/plugin`.
- The agent tools `plugins_list` / `plugins_toggle` cannot switch off guard.
- **Skill router:** a `<skill-hint>` for the installed skill that fits the prompt.

### auto-verify: [full README](auto-verify/README.md)

- After every successful `write` / `edit` / `patch`: JSON/JSONC parse with line/column, JS/TS syntax via the in-process `Bun.Transpiler`, XML well-formedness for `.csproj`/`.xaml`/`.config`/`.resx`, Python `ast.parse`, and for `.cs` a `dotnet build <nearest .csproj> --no-restore --no-dependencies` (max 5 folders up, 30 s timeout, 8 s cooldown, never a solution).
- Only failures are appended to the tool result (first 15 lines); missing `dotnet`/`python` never fails a call.

### notify: [full README](notify/README.md)

- Event bus (`session.execution.*`, `permission.asked`, `form.created`) with an `experimental.idle` fallback; root sessions only.
- Windows: `powershell.exe -EncodedCommand` (Windows PowerShell 5.1) with its own hidden console (WinRT toast with PowerShell's registered app id → BalloonTip fallback; `SoundPlayer` at 100 %, WPF `MediaPlayer` with real volume below). Every step reports its result; failures are logged to `notify-errors.log` and shown, never silent. macOS `osascript` + `afplay`; Linux `notify-send` + `paplay`. All text is passed as data, never through a shell.
- `/notify` settings dialog with a test button; settings in `notify-settings.json`. `/notify-test` (or the `notify_test` tool) shows one toast, plays one sound and reports the exact result.
- 1.0.1 fixes "nothing happens on Windows": the process used to be spawned detached, and a detached `powershell.exe` has no console and exits without running anything.

### todo-tracker: [full README](todo-tracker/README.md)

- `todo_set` / `todo_update` / `todo_list`, persisted per session; sidebar panel (`sidebar.content` slot, Solid JSX compiled by OpenCode's TUI) and `/todos`.
- `<todo-tracker>` reminder while tasks are open; subagent assignment from `T3` mentions; new TODO/FIXME noticed in edited files.
- OpenCode's own `todowrite` is experimental and off by default in 2.4.2; if you enable it, its lists are mirrored.

### jira-comment: [full README](jira-comment/README.md)

- `/jira-comment [TICKET] [note]` (ticket from the branch `pkr/PROJ-123` / `feature/proj-123-…` when omitted): Done / Not done / remaining from todo-tracker, commits from `git log <base>..HEAD` with the `PROJ-123 | ` prefix stripped, `git diff --shortstat`, notes. Layout from an optional Markdown template (`~/.config/opencode/jira-comment-template.md`).
- Never posts without confirmation: preview dialog → *Post*; the `jira_comment` tool asks through OpenCode's permission prompt, and the plugin forces "ask" for it even under allow-all rules.
- Posting: a 2.4.2 plugin cannot call MCP tools directly (`ctx.mcp` is list + config only), so the approved text goes to the agent, which posts it with your Jira MCP tool; fallback is the Jira REST API (`JIRA_BASE_URL`, `JIRA_API_TOKEN`, `JIRA_EMAIL`; ADF body for Cloud v3, wiki markup for Server/DC v2). Not yet tried against a real Jira.

### stash-session: [full README](stash-session/README.md)

- `/park [name]`: note dialog (prefilled from the tasks), then `git stash push --include-untracked -m "opencode-park: <name> [<id>]"`, plus a copy of the todo-tracker tasks, session id, branch and note in `~/.local/share/opencode/stash-session/`.
- `/resume [name]`: picker, then offers to park changes that are in the way, switch back to the parked branch, and continue in the original session (`ctx.ui.router.navigate`). Applies by stash sha, drops the stash only after a clean apply, keeps it on conflicts (resolve, then `/resume` again). It checks first for untracked-file collisions, unmerged files and a merge/rebase in progress, and changes nothing if one fails.
- OpenCode 2.4.2's built-in `/sessions` also has the alias `resume`, so the slash popup lists two `/resume` rows. `/resume <name>` always runs this plugin; for plain `/resume`, pick the *Pick parked work…* row (or `ctrl+p` → *Resume parked work*).

### session-finder: [full README](session-finder/README.md)

- `/find <words>` searches all past sessions (every project); `/find --current <words>` searches the open session; bare `/find` asks for the scope first. Enter opens the session, ctrl+y adds its summary to the current one.
- Tools `session_search` (`scope`: `all` / `current` / `project`) and `session_summary`; a local full-text index refreshed in the background, plus a one-line hint when your prompt refers to earlier work.

Defaults work with no configuration. Optional settings are in each plugin's README.

## Development

```bash
bun memory/test.mjs   # bun is the runtime OpenCode 2 uses; node <dir>/test.mjs works too (Node 22+)
bun speed/test.mjs
bun guard/test.mjs
bun pulse/test.mjs    # needs git
bun repo-index/test.mjs
bun manager/test.mjs
bun auto-verify/test.mjs
bun notify/test.mjs        # nothing is shown or played; runs the Windows script in pwsh if installed
bun todo-tracker/test.mjs
bun jira-comment/test.mjs  # needs git; Jira HTTP is mocked
bun stash-session/test.mjs # needs git
bun session-finder/test.mjs
bun injection-guard/test.mjs  # bun only
bun repo-index/bench.mjs 168 15   # benchmark on a synthetic 168-project solution
```

`test.mjs`, `bench.mjs`, `fixture.mjs` and `manager/toggle-snippet.js` are not needed at runtime.

Last verified on 2026-11-30 on Bun 1.4.4 and Node 24.22.1, all passing: memory 17, speed 14, guard 11, pulse 11, repo-index 10, manager 7, auto-verify 10, notify 10 and todo-tracker 7 test groups. Since then jira-comment (17), stash-session (18) and session-finder (14) were added; they passed when they were written. On 2026-12-03 injection-guard (19) was added and the guard (11, one new self-protection check) and manager (7, injection-guard is protected) suites were rerun on Bun 1.4.4, all passing; the other suites were not rerun that day.

End-to-end in `@opencode/cli` 2.4.2, with the first nine plugins and 16 skills loaded together against a scripted mock model:
- **Load and logs:** all nine report `active` in `GET /api/plugin` (manager, notify, todo-tracker with `"tui": true`); 0 ERROR/WARN log lines; 27 plugin tools, no duplicates with each other or with the built-in tools.
- **Big repo (168-project solution):**
  - the navigator and lookup were present on every request;
  - memory recall surfaced the matching memory, and `<skill-hint>` suggested `dotnet-debug`;
  - a class written by the agent was found by `repo_find_symbol` in the very next step;
  - pulse auto-checkpoints paused, and guard blocked `.env`.
- **auto-verify:** broken JSON, broken JS and mismatched XML written by the agent were reported in the same tool result with line/column; the fixed files stayed silent.
- **todo-tracker:** `todo_set` / `todo_update` drove the `<todo-tracker done= total= open=>` block on every request; a FIXME written by the agent was noticed; in the real TUI the sidebar panel updated live and `/todos` changed statuses.
- **notify:** a "finished" notification was planned from the real event stream (dry run); in the real TUI `/notify` changed mode and volume and saved `notify-settings.json`.
- **Live toggles:** disabling memory, repo-index, auto-verify, notify or todo-tracker in `/pm` removed its tools and context from the next request (and hid the todo panel); re-enabling brought them back. The agent was refused when it tried to disable guard.
- **Tiny repo:** no navigator, while the tools still worked.
- **TUI:** `/pm` was exercised in the real TUI through tmux: soft toggle, hard toggle of a third-party plugin with a live unload and reload, and auto-discovery of a new file.
- **Not tested on real Windows/macOS:** the Windows notify script was parsed and run with PowerShell 7 on Linux only (every step reports, the injection probe stays inert); the toast and sound themselves were not seen or heard on Windows. Use `/notify-test` to check. `dotnet build` was exercised with a stand-in `dotnet`.

## Credits

- **[true-mem](https://github.com/rizal72/true-mem)** by rizal72 (MIT): the memory model ported in `memory.js`.
- **[OpenSlimedit](https://github.com/ASidorenkoCode/openslimedit)** by ASidorenkoCode (MIT): line-range edits in `speed.js`.
- **[Dynamic Context Pruning](https://github.com/Tarquinen/opencode-dynamic-context-pruning)** by Tarquinen (AGPL-3.0): pruning ideas followed in `speed.js`. They were re-implemented from its documentation; no DCP code is used.
- **[opencode-guard](https://github.com/gigi206/opencode-guard)** by gigi206, **[opencode-bunker](https://github.com/impacte-tech/opencode-bunker)** and **[opencode-security-agent](https://github.com/red-orbita/opencode-security-agent)**: rule ideas for `guard.js` (no code used).

MIT License, see [LICENSE](LICENSE).
