# opencode-plugins

Repository: <https://github.com/xTryhard8723/opencode-plugins>

Two drop-in **OpenCode 2.x** plugins in one repo. Copy the `.js` files into your plugins folder. No `npm install`, no build, no server, no API key.

| plugin | file | what it does |
|---|---|---|
| **[memory](memory/README.md)** | `memory/memory.js` | Selective, persistent cross-session memory (SQLite + `MEMORY.md`). Tell OpenCode something once ("remember that…", "zapamatuj si, že…") and later sessions know it. |
| **[speed](speed/README.md)** | `speed/speed.js` | Smaller, faster model requests. Prunes dead weight from the outgoing history (your saved session is unchanged) and lets the agent edit by line range (`oldString: "lines:55-64"`). |

They work together cleanly. Both were tested side by side in `@opencode/cli` 2.4.2: each reports `"status": "active"`, they use different hook responsibilities, and neither depends on the other. Install one or both. Windows, macOS and Linux are supported.

## Install both

You need OpenCode 2.x. The plugins were tested with `@opencode/cli` 2.4.2.

1. Download the ZIP: <https://github.com/xTryhard8723/opencode-plugins/archive/refs/heads/main.zip>
2. Unzip it (it extracts to `opencode-plugins-main/`).
3. Copy **`memory/memory.js`** and/or **`speed/speed.js`** into your OpenCode plugins folder:
   - every project: `~/.config/opencode/plugins/` (Windows: `%USERPROFILE%\.config\opencode\plugins\`)
   - one project only: `<project>/.opencode/plugins/`
4. Restart OpenCode (`opencode service restart`, or close and reopen it).

Install each plugin in **one** of the two places, not both.

### Windows (PowerShell) — both plugins

```powershell
$zip  = Join-Path $env:TEMP "opencode-plugins.zip"
Invoke-WebRequest "https://github.com/xTryhard8723/opencode-plugins/archive/refs/heads/main.zip" -OutFile $zip
Expand-Archive $zip -DestinationPath $env:TEMP -Force
$dest = Join-Path $HOME ".config\opencode\plugins"
New-Item -ItemType Directory -Force -Path $dest | Out-Null
Copy-Item (Join-Path $env:TEMP "opencode-plugins-main\memory\memory.js") $dest -Force
Copy-Item (Join-Path $env:TEMP "opencode-plugins-main\speed\speed.js") $dest -Force
opencode service restart
```

To install only one of them, run the same commands and skip the `Copy-Item` line you do not want.

### macOS / Linux (bash or zsh) — both plugins

```bash
curl -L -o /tmp/opencode-plugins.zip https://github.com/xTryhard8723/opencode-plugins/archive/refs/heads/main.zip
unzip -o /tmp/opencode-plugins.zip -d /tmp
mkdir -p ~/.config/opencode/plugins
cp /tmp/opencode-plugins-main/memory/memory.js ~/.config/opencode/plugins/
cp /tmp/opencode-plugins-main/speed/speed.js ~/.config/opencode/plugins/
opencode service restart
```

To install only one of them, skip the `cp` line you do not want.

### One project only

Run this from the project root, after downloading and unzipping as above.

**bash / zsh — both plugins:**

```bash
mkdir -p .opencode/plugins
cp /tmp/opencode-plugins-main/memory/memory.js .opencode/plugins/
cp /tmp/opencode-plugins-main/speed/speed.js .opencode/plugins/
```

**PowerShell — both plugins:**

```powershell
New-Item -ItemType Directory -Force -Path .opencode\plugins | Out-Null
Copy-Item (Join-Path $env:TEMP "opencode-plugins-main\memory\memory.js") .opencode\plugins\ -Force
Copy-Item (Join-Path $env:TEMP "opencode-plugins-main\speed\speed.js") .opencode\plugins\ -Force
```

To install only one, skip the copy line you do not want.

If you set `OPENCODE_CONFIG_DIR` or `XDG_CONFIG_HOME`, use that config folder instead of `~/.config/opencode`.

### Uninstall

Delete `memory.js` and/or `speed.js` from the plugins folder and restart OpenCode.

- Memories stay in `~/.config/opencode/memory/` until you delete that folder.
- `speed.js` stores nothing on disk. To switch it off for one run without deleting it, start OpenCode with `OPENCODE_SPEED=off`.

## What each plugin does

### memory — [full README](memory/README.md)

A single-file OpenCode 2 port of the memory model from [true-mem](https://github.com/rizal72/true-mem) (MIT). It keeps **only selected, important facts** (preferences, rules, decisions, lessons), never the whole conversation.

- **Automatic capture** of explicit phrases such as "remember that…" / "zapamatuj si, že…".
- **Agent tools:** `memory_add`, `memory_search`, `memory_list`, `memory_get`, `memory_update`, `memory_forget`.
- **Automatic injection** of a ranked, capped `<persistent_memory>` block into every session (`session.hook("context")`). Empty memory injects nothing.
- **Storage:** `~/.config/opencode/memory/memory.db` (built-in `bun:sqlite` + FTS5) and a readable `MEMORY.md` mirror. Secrets that look like API keys or tokens are refused; near-duplicates are merged.

### speed — [full README](speed/README.md)

Context pruning inspired by [Dynamic Context Pruning](https://github.com/Tarquinen/opencode-dynamic-context-pruning) (ideas only; no DCP code) plus line-range edits ported from [OpenSlimedit](https://github.com/ASidorenkoCode/openslimedit) (MIT).

- **Dedup / stale reads / failed-input purge / trim** of old tool outputs, applied only to the outgoing request.
- **Prompt-cache friendly:** pruning happens in batches (default: only when at least ~20 KB / ~5k tokens can be saved). The 6 newest tool results are never touched.
- **Line-range edits:** `oldString: "lines:55-64"` is expanded only if the file is still byte-identical to the agent's last read.
- In the OpenCode 2.4.2 test (a long session with repeated reads, tests and edits), the last request was **63 % smaller** (OpenAI format) and **71 % smaller** (Anthropic format). A short session with distinct reads is essentially unchanged. The plugin does not make the model itself faster.

Defaults work with no configuration. Optional settings (and when to change them) are in each plugin's README.

## Development

```bash
bun memory/test.mjs   # the runtime OpenCode 2 uses
bun speed/test.mjs
```

`test.mjs` is not needed at runtime. Only copy the `.js` files.

## Credits

- **[true-mem](https://github.com/rizal72/true-mem)** by rizal72 (MIT): the memory model ported in `memory.js`.
- **[OpenSlimedit](https://github.com/ASidorenkoCode/openslimedit)** by ASidorenkoCode (MIT): line-range edits in `speed.js`.
- **[Dynamic Context Pruning](https://github.com/Tarquinen/opencode-dynamic-context-pruning)** by Tarquinen (AGPL-3.0): pruning ideas followed in `speed.js`. They were re-implemented from its documentation; no DCP code is used.

MIT License, see [LICENSE](LICENSE).
