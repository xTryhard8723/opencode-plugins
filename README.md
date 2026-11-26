# opencode-plugins

Repository: <https://github.com/xTryhard8723/opencode-plugins>

Four drop-in **OpenCode 2.x** plugins in one repo. Each one is a single `.js` file: copy it into your plugins folder. No `npm install`, no build, no server, no API key.

| plugin | file | what it does |
|---|---|---|
| **[memory](memory/README.md)** | `memory/memory.js` | Selective, persistent cross-session memory (SQLite + `MEMORY.md`). Tell OpenCode something once ("remember that…", "zapamatuj si, že…") and later sessions know it. |
| **[speed](speed/README.md)** | `speed/speed.js` | Smaller, faster model requests. Prunes dead weight from the outgoing history (your saved session is unchanged) and lets the agent edit by line range (`oldString: "lines:55-64"`). |
| **[guard](guard/README.md)** | `guard/guard.js` | Safety and secret shield. Blocks `rm -rf ~`, force-push to `main`, `git reset --hard`, `DROP TABLE`, hardcoded tokens in files and commands, reads of `.env`/SSH keys. Redacts secrets from tool output before the model sees them. |
| **[pulse](pulse/README.md)** | `pulse/pulse.js` | Git time-travel. Automatic checkpoint before every agent turn (tracked + untracked files), diff/restore any file or the whole tree, without touching your index, branch or stash. Plus session telemetry. |

All four work together. They were loaded side by side in `@opencode/cli` 2.4.2: each reports `"status": "active"` in `GET /api/plugin`, the 17 plugin tools have no name collisions, and the run logged no errors or warnings. Install any combination. Windows, macOS and Linux are supported.

## Tools at a glance

| plugin | tools |
|---|---|
| memory | `memory_add`, `memory_search`, `memory_list`, `memory_get`, `memory_update`, `memory_forget` |
| speed | none (works through hooks; adds `lines:START-END` support to `edit`) |
| guard | `guard_status`, `guard_scan`, `guard_allow_once` |
| pulse | `pulse_checkpoint`, `pulse_checkpoints`, `pulse_diff`, `pulse_restore`, `pulse_stats` |

## Install

You need OpenCode 2.x. The plugins were tested with `@opencode/cli` 2.4.2.

The repository is private, so download it while signed in (`gh auth login` once, or use your normal git credentials):

```bash
gh repo clone xTryhard8723/opencode-plugins /tmp/opencode-plugins
# or: git clone https://github.com/xTryhard8723/opencode-plugins.git /tmp/opencode-plugins
```

Then copy the `.js` files you want into your OpenCode plugins folder:

- every project: `~/.config/opencode/plugins/` (Windows: `%USERPROFILE%\.config\opencode\plugins\`)
- one project only: `<project>/.opencode/plugins/`

Install each plugin in **one** of the two places, not both. Restart OpenCode afterwards (`opencode service restart`, or close and reopen it).

### macOS / Linux (bash or zsh): all four

```bash
mkdir -p ~/.config/opencode/plugins
for p in memory speed guard pulse; do cp /tmp/opencode-plugins/$p/$p.js ~/.config/opencode/plugins/; done
opencode service restart
```

### Windows (PowerShell): all four

```powershell
gh repo clone xTryhard8723/opencode-plugins "$env:TEMP\opencode-plugins"
$dest = Join-Path $HOME ".config\opencode\plugins"
New-Item -ItemType Directory -Force -Path $dest | Out-Null
foreach ($p in "memory","speed","guard","pulse") { Copy-Item "$env:TEMP\opencode-plugins\$p\$p.js" $dest -Force }
opencode service restart
```

To install only some of them, change the list (`for p in guard pulse` / `foreach ($p in "guard","pulse")`).

### One project only

Run from the project root: `mkdir -p .opencode/plugins && cp /tmp/opencode-plugins/guard/guard.js .opencode/plugins/` (PowerShell: `New-Item -ItemType Directory -Force .opencode\plugins | Out-Null; Copy-Item "$env:TEMP\opencode-plugins\guard\guard.js" .opencode\plugins\`).

If you set `OPENCODE_CONFIG_DIR` or `XDG_CONFIG_HOME`, use that config folder instead of `~/.config/opencode`.

### Uninstall

Delete the `.js` file(s) from the plugins folder and restart OpenCode.

- Memories stay in `~/.config/opencode/memory/` until you delete that folder.
- `speed.js` and `guard.js` store nothing on disk. Switch them off for one run with `OPENCODE_SPEED=off` / `OPENCODE_GUARD_MODE=off`.
- `pulse.js` checkpoints live inside each repository's `.git` (hidden refs plus one JSON file). The [pulse README](pulse/README.md#configuration) shows how to remove them.

## What each plugin does

### memory: [full README](memory/README.md)

A single-file OpenCode 2 port of the memory model from [true-mem](https://github.com/rizal72/true-mem) (MIT). It keeps **only selected, important facts** (preferences, rules, decisions, lessons), never the whole conversation.

- **Automatic capture** of explicit phrases such as "remember that…" / "zapamatuj si, že…".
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

Defaults work with no configuration. Optional settings are in each plugin's README.

## Development

```bash
bun memory/test.mjs   # bun is the runtime OpenCode 2 uses; node <dir>/test.mjs works too (Node 22+)
bun speed/test.mjs
bun guard/test.mjs
bun pulse/test.mjs    # needs git
```

`test.mjs` is not needed at runtime. Only copy the `.js` files.

Last verified (2026-11-26) on Bun 1.4.4 and Node 24.22.1: memory 14, speed 13, guard 10 and pulse 9 test groups, all passing. The plugins were also run end-to-end in `@opencode/cli` 2.4.2, all four loaded together against a scripted mock model.

## Credits

- **[true-mem](https://github.com/rizal72/true-mem)** by rizal72 (MIT): the memory model ported in `memory.js`.
- **[OpenSlimedit](https://github.com/ASidorenkoCode/openslimedit)** by ASidorenkoCode (MIT): line-range edits in `speed.js`.
- **[Dynamic Context Pruning](https://github.com/Tarquinen/opencode-dynamic-context-pruning)** by Tarquinen (AGPL-3.0): pruning ideas followed in `speed.js`. They were re-implemented from its documentation; no DCP code is used.
- **[opencode-guard](https://github.com/gigi206/opencode-guard)** by gigi206, **[opencode-bunker](https://github.com/impacte-tech/opencode-bunker)** and **[opencode-security-agent](https://github.com/red-orbita/opencode-security-agent)**: rule ideas for `guard.js` (no code used).

MIT License, see [LICENSE](LICENSE).
