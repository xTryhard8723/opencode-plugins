# opencode-plugins

Repository: <https://github.com/xTryhard8723/opencode-plugins>

Six drop-in **OpenCode 2.x** plugins in one repo. Five are a single `.js` file, and the plugin manager is a small folder. Copy them into your plugins folder. No `npm install`, no build, no server, no API key.

They **work by themselves in the background, driven by your prompts**. Say *"najdi bug ve FileExplorer, refresh stromu nefunguje"* and, before the model answers:
- repo-index has looked up the matching project, its dependents and symbols;
- memory has recalled what it knows about FileExplorer;
- the skill router has suggested `dotnet-debug`;
- guard is watching every command;
- pulse is ready to undo.

Every tool can still be called by hand, and everything can be switched on or off live with **`/pm`**.

| plugin | file | what it does |
|---|---|---|
| **[memory](memory/README.md)** | `memory/memory.js` | Selective, persistent cross-session memory (SQLite + `MEMORY.md`). Tell OpenCode something once ("remember that…", "zapamatuj si, že…") and later sessions know it. |
| **[speed](speed/README.md)** | `speed/speed.js` | Smaller, faster model requests. Prunes dead weight from the outgoing history (your saved session is unchanged) and lets the agent edit by line range (`oldString: "lines:55-64"`). |
| **[guard](guard/README.md)** | `guard/guard.js` | Safety and secret shield. Blocks `rm -rf ~`, force-push to `main`, `git reset --hard`, `DROP TABLE`, hardcoded tokens in files and commands, reads of `.env`/SSH keys. Redacts secrets from tool output before the model sees them. |
| **[pulse](pulse/README.md)** | `pulse/pulse.js` | Git time-travel. Automatic checkpoint before every agent turn (tracked + untracked files), diff/restore any file or the whole tree, without touching your index, branch or stash. Pauses itself in huge repos so it never slows you down. Plus session telemetry. |
| **[repo-index](repo-index/README.md)** | `repo-index/repo-index.js` | Instant navigation for huge multi-project solutions (168+ `.csproj`, WinForms + WCF). SQLite index of projects, the dependency graph in both directions, and symbols. In a large repo every request automatically gets a `<monorepo-navigator>` block with a lookup for your prompt. |
| **[plugin manager](manager/README.md)** | `manager/` (`server.js`, `shared.js`, `tui.js`) | `/pm` in the TUI: switch any plugin on or off live, with no restart. New plugins appear automatically. Also includes the skill router, which suggests the matching skill for each prompt. |

All six work together. They were loaded side by side in `@opencode/cli` 2.4.2: each reports `"status": "active"` in `GET /api/plugin`, the 20 plugin tools have no name collisions, and the run logged no errors or warnings. Install any combination. They are written for Windows, macOS and Linux, but were tested on Linux only.

## What runs automatically (and how to switch it off)

| plugin | automatic, from your prompt | off switch |
|---|---|---|
| repo-index | builds/refreshes the index in the background; large repo (≥ 10 projects) → `<monorepo-navigator>` rules + lookup of your prompt; files the agent writes are re-indexed at once; tiny repo → nothing | `/pm`, `OPENCODE_REPO_INDEX_AUTO=off` |
| memory | ranked memory block; **recall** of memories matching your message; capture of "remember that…"; one-line nudge to save lasting rules/decisions | `/pm`, options `recall` / `nudge` / `autoCapture` |
| skill router (manager) | one `<skill-hint>` line when an installed skill clearly fits your prompt (Czech intents understood) | `/pm` → Features → skill-router |
| guard | checks every tool call before it runs, redacts secrets after | `/pm` (only you, not the agent), `OPENCODE_GUARD_MODE` |
| pulse | checkpoint before the first change of each prompt; **pauses itself** in huge repos (> 5,000 files or > 20 .NET projects, or a checkpoint slower than 2 s) | `/pm`, `OPENCODE_PULSE_AUTO_CHECKPOINT=auto\|on\|off` |
| speed | prunes dead weight from every outgoing request | `/pm`, `OPENCODE_SPEED=off` |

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
| plugin manager | `plugins_list`, `plugins_toggle` (cannot disable guard); TUI command `/pm` |

## Install

You need OpenCode 2.x. The plugins were tested with `@opencode/cli` 2.4.2.

The repository is private, so download it while signed in (`gh auth login` once, or use your normal git credentials):

```bash
gh repo clone xTryhard8723/opencode-plugins /tmp/opencode-plugins
# or: git clone https://github.com/xTryhard8723/opencode-plugins.git /tmp/opencode-plugins
```

Then copy the `.js` files you want (and the `manager/` folder) into your OpenCode plugins folder:

- every project: `~/.config/opencode/plugins/` (Windows: `%USERPROFILE%\.config\opencode\plugins\`)
- one project only: `<project>/.opencode/plugins/`

Install each plugin in **one** of the two places, not both. Restart OpenCode afterwards (`opencode service restart`, or close and reopen it).

### macOS / Linux (bash or zsh): all six

```bash
mkdir -p ~/.config/opencode/plugins/manager
for p in memory speed guard pulse repo-index; do cp /tmp/opencode-plugins/$p/$p.js ~/.config/opencode/plugins/; done
cp /tmp/opencode-plugins/manager/{server.js,shared.js,tui.js} ~/.config/opencode/plugins/manager/
opencode service restart
```

### Windows (PowerShell): all six

```powershell
gh repo clone xTryhard8723/opencode-plugins "$env:TEMP\opencode-plugins"
$dest = Join-Path $HOME ".config\opencode\plugins"
New-Item -ItemType Directory -Force -Path (Join-Path $dest "manager") | Out-Null
foreach ($p in "memory","speed","guard","pulse","repo-index") { Copy-Item "$env:TEMP\opencode-plugins\$p\$p.js" $dest -Force }
foreach ($f in "server.js","shared.js","tui.js") { Copy-Item "$env:TEMP\opencode-plugins\manager\$f" (Join-Path $dest "manager") -Force }
opencode service restart
```

To install only some of them, change the list (`for p in guard pulse` / `foreach ($p in "guard","pulse")`).

### One project only

Run from the project root: `mkdir -p .opencode/plugins && cp /tmp/opencode-plugins/guard/guard.js .opencode/plugins/` (PowerShell: `New-Item -ItemType Directory -Force .opencode\plugins | Out-Null; Copy-Item "$env:TEMP\opencode-plugins\guard\guard.js" .opencode\plugins\`).

If you set `OPENCODE_CONFIG_DIR` or `XDG_CONFIG_HOME`, use that config folder instead of `~/.config/opencode`.

### Uninstall

Delete the `.js` file(s) (and the `manager/` folder) from the plugins folder and restart OpenCode. To switch one off temporarily, use `/pm` instead.

- Memories stay in `~/.config/opencode/memory/` until you delete that folder.
- `speed.js` and `guard.js` store nothing on disk. Switch them off for one run with `OPENCODE_SPEED=off` / `OPENCODE_GUARD_MODE=off`.
- repo-index databases live in `~/.cache/opencode/repo-index/` (Windows: `%LOCALAPPDATA%\opencode\repo-index\`); delete the folder to reset.
- The plugin manager keeps its toggle state in `~/.config/opencode/plugins-state.json`.
- `pulse.js` checkpoints live inside each repository's `.git` (hidden refs plus one JSON file). The [pulse README](pulse/README.md#configuration) shows how to remove them.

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

Defaults work with no configuration. Optional settings are in each plugin's README.

## Development

```bash
bun memory/test.mjs   # bun is the runtime OpenCode 2 uses; node <dir>/test.mjs works too (Node 22+)
bun speed/test.mjs
bun guard/test.mjs
bun pulse/test.mjs    # needs git
bun repo-index/test.mjs
bun manager/test.mjs
bun repo-index/bench.mjs 168 15   # benchmark on a synthetic 168-project solution
```

`test.mjs`, `bench.mjs`, `fixture.mjs` and `manager/toggle-snippet.js` are not needed at runtime.

Last verified on 2026-11-26 on Bun 1.4.4 and Node 24.22.1, all passing: memory 17, speed 14, guard 11, pulse 11, repo-index 10 and manager 7 test groups.

End-to-end in `@opencode/cli` 2.4.2, with all six plugins and 15 skills loaded together against a scripted mock model:
- **Load and logs:** 0 ERROR/WARN log lines; 20 plugin tools with no duplicates.
- **Big repo (168-project solution):**
  - the navigator and lookup were present on every request;
  - memory recall surfaced the FileExplorer memory, and `<skill-hint>` suggested `dotnet-debug`;
  - a class written by the agent was found by `repo_find_symbol` in the very next step;
  - pulse auto-checkpoints paused, and guard blocked `.env`.
- **Live toggles:** disabling memory or repo-index removed its tools and context from the next request, and re-enabling brought them back on the next request. The agent was refused when it tried to disable guard.
- **Tiny repo:** no navigator, while the tools still worked.
- **TUI:** `/pm` was exercised in the real TUI through tmux: soft toggle, hard toggle of a third-party plugin with a live unload and reload, and auto-discovery of a new file.

## Credits

- **[true-mem](https://github.com/rizal72/true-mem)** by rizal72 (MIT): the memory model ported in `memory.js`.
- **[OpenSlimedit](https://github.com/ASidorenkoCode/openslimedit)** by ASidorenkoCode (MIT): line-range edits in `speed.js`.
- **[Dynamic Context Pruning](https://github.com/Tarquinen/opencode-dynamic-context-pruning)** by Tarquinen (AGPL-3.0): pruning ideas followed in `speed.js`. They were re-implemented from its documentation; no DCP code is used.
- **[opencode-guard](https://github.com/gigi206/opencode-guard)** by gigi206, **[opencode-bunker](https://github.com/impacte-tech/opencode-bunker)** and **[opencode-security-agent](https://github.com/red-orbita/opencode-security-agent)**: rule ideas for `guard.js` (no code used).

MIT License, see [LICENSE](LICENSE).
