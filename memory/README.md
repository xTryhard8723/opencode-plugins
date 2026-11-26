# opencode-simple-memory

Repository: <https://github.com/xTryhard8723/opencode-plugins>

This plugin lives in the [opencode-plugins](https://github.com/xTryhard8723/opencode-plugins) monorepo, next to [speed](../speed/README.md) (`speed.js`). Both can sit in the same `plugins/` folder.

Selective, persistent cross-session memory for **OpenCode 2.x**, in a single drop-in file.

Tell OpenCode something important once ("remember that…", "zapamatuj si, že…") and every later session knows it.
It keeps **only selected, important facts** (preferences, rules, decisions, lessons) and never dumps the whole conversation.

- **One file, zero setup.** Copy `memory.js` into your plugins folder. No `npm install`, no build step, no server, no API key, no vector DB.
- **Local SQLite database.** Uses the SQLite driver built into OpenCode's runtime (`bun:sqlite`), with FTS5 full-text search. You also get a readable `MEMORY.md` mirror.
- **Global and per-project memory.** Preferences follow you everywhere. Project decisions stay with their repository.
- **Automatic injection.** Important memories are added to the system prompt of every session, ranked and capped.
- **Windows, macOS, Linux.** It only uses `node:os`, `node:path` and `node:fs`, plus the built-in SQLite. There are no shell commands or hard-coded paths.

> This is an OpenCode 2 port of the memory model from **[true-mem](https://github.com/rizal72/true-mem)** by **rizal72** (MIT), an OpenCode 1 plugin.
> It keeps true-mem's classifications, explicit "remember" detection, Jaccard reconsolidation and tiered injection.
> It was rewritten from scratch for the OpenCode 2 plugin API as one dependency-free file.
> It adds agent tools and leaves out true-mem's automatic extraction of every message, its decay model and its embeddings. See [Credits](#credits).

## Install

You need OpenCode 2.x. The plugin was tested with `@opencode/cli` 2.4.2.

1. Download the ZIP: <https://github.com/xTryhard8723/opencode-plugins/archive/refs/heads/main.zip>
2. Unzip it (it extracts to `opencode-plugins-main/`).
3. Copy **only `memory/memory.js`** into your OpenCode plugins folder:
   - every project: `~/.config/opencode/plugins/` (Windows: `%USERPROFILE%\.config\opencode\plugins\`)
   - one project only: `<project>/.opencode/plugins/`
4. Restart OpenCode (`opencode service restart`, or close and reopen it).

Install it in **one** of the two places, not both.

### Windows (PowerShell)

```powershell
$zip  = Join-Path $env:TEMP "opencode-plugins.zip"
Invoke-WebRequest "https://github.com/xTryhard8723/opencode-plugins/archive/refs/heads/main.zip" -OutFile $zip
Expand-Archive $zip -DestinationPath $env:TEMP -Force
$dest = Join-Path $HOME ".config\opencode\plugins"
New-Item -ItemType Directory -Force -Path $dest | Out-Null
Copy-Item (Join-Path $env:TEMP "opencode-plugins-main\memory\memory.js") $dest -Force
opencode service restart
```

### macOS / Linux (bash or zsh)

```bash
curl -L -o /tmp/opencode-plugins.zip https://github.com/xTryhard8723/opencode-plugins/archive/refs/heads/main.zip
unzip -o /tmp/opencode-plugins.zip -d /tmp
mkdir -p ~/.config/opencode/plugins
cp /tmp/opencode-plugins-main/memory/memory.js ~/.config/opencode/plugins/
opencode service restart
```

### One project only

Run this from the project root, after downloading and unzipping as above:

```bash
mkdir -p .opencode/plugins && cp /tmp/opencode-plugins-main/memory/memory.js .opencode/plugins/
```

```powershell
New-Item -ItemType Directory -Force -Path .opencode\plugins | Out-Null
Copy-Item (Join-Path $env:TEMP "opencode-plugins-main\memory\memory.js") .opencode\plugins\ -Force
```

If you set `OPENCODE_CONFIG_DIR` or `XDG_CONFIG_HOME`, use that config folder instead of `~/.config/opencode`.

### Uninstall

Delete `memory.js` from the plugins folder. Your memories stay in the `memory/` folder (see below) until you delete it.

## How it works

### What gets remembered (selective by design)

A memory is saved in only two ways:

1. **You ask for it explicitly.** Prompts that contain phrases like "remember that …", "don't forget …", "keep in mind …", "zapamatuj si, že …", "pamatuj si …", "nezapomeň …" or "měj na paměti …" are captured automatically, with no model call. German, Spanish, French, Italian, Polish and Slovak phrases work too. Only the sentence after the phrase is stored. Questions such as "do you remember …?", code blocks and long pastes are ignored.
2. **The agent decides it is durable.** The agent gets a `memory_add` tool. Its instructions say to save only explicit requests, stable preferences and rules, project decisions and hard-won lessons, and never chatter, temporary task state or secrets.

Anything that looks like an API key, token or private key is refused.

Near-duplicates are merged using true-mem's reconsolidation:

- word overlap ≥ 0.85 means **duplicate**: the existing memory is reinforced, not added twice.
- overlap ≥ 0.7 with the same classification means **conflict**: the newer wording replaces the old one.
- anything else is stored as a new memory.

### Classification and scope

| classification | meaning | default scope |
|---|---|---|
| `constraint` | hard rule ("never push to main") | global |
| `preference` | how you like things | global |
| `learning` | lesson / gotcha | global |
| `procedural` | how to do something | global |
| `decision` | a choice made for the project | project |
| `semantic` | any other durable fact | project |

Phrases such as "in this project" / "v tomto projektu" force project scope. Phrases such as "globally", "in all projects" or "všude" force global scope. A project is identified by its root directory, the git root that OpenCode reports. Outside a project (home folder, drive root) everything is global.

### Automatic context injection

On every agent model request, the plugin adds one `<persistent_memory>` block to the system prompt. The block holds:

- project memories, then global memories
- ordered by tier (constraints → preferences/decisions → learnings/procedures → facts), then importance and how often each was reinforced
- capped at 6000 characters and 30 memories by default, with a note when lower-priority memories were left out (the agent can still find them with `memory_search`)

The always-on part is deterministic: it only changes when memories change, so provider prompt caching keeps working. If you have no memories, nothing is injected and no files are created.

**Automatic recall from your prompt.** When you have more memories than fit in the block, the plugin also searches them with your latest message ("najdi bug ve FileExplorer…") and appends up to 5 matching ones that were left out, under `## Recalled for this request (matched your latest message)`. You don't need to ask "do you remember…"; the agent can still use `memory_search` on demand. Turn it off with the `recall: false` option.

**Capture nudge.** When your message states a lasting rule or decision ("from now on we always…", "odteď vždy…", "we decided…") but is not an explicit "remember that…", one short line asks the agent to save it with `memory_add` if it is durable. Option `nudge: false` turns it off.

**Plugin manager.** `/pm` switches memory off and on live: while it is off, no block is injected, nothing is captured and the memory tools are removed from requests.

### Tools for the agent

| tool | what it does |
|---|---|
| `memory_add` | save one durable fact (`content`, optional `classification`, `importance` 1–5, `tags`, `scope`) |
| `memory_search` | full-text search (FTS5, prefix and diacritics-insensitive) |
| `memory_list` | list memories, most important first (filter by `scope` / `classification`) |
| `memory_get` | read one memory by id |
| `memory_update` | change wording, classification, importance, tags or scope |
| `memory_forget` | delete a memory |

You can also just talk to the agent: "what do you remember about me?", "forget the thing about tabs".

### Where memories are stored

| file | purpose |
|---|---|
| `~/.config/opencode/memory/memory.db` | the SQLite database (global and all projects) |
| `~/.config/opencode/memory/MEMORY.md` | readable mirror, regenerated after every change (**read-only**: edits are not read back) |

On Windows the folder is `%USERPROFILE%\.config\opencode\memory\`, the same config root OpenCode uses. Set `OPENCODE_MEMORY_DIR` to keep memories somewhere else, for example a synced folder.

## Options (optional)

The plugin works without configuration. If you want to change the defaults, load the plugin through `plugins` in `opencode.jsonc` with `options`. OpenCode only accepts directories there, so put `memory.js` in its own folder and rename it to `index.js`:

```jsonc
// ~/.config/opencode/opencode.jsonc   (memory.js copied to ~/.config/opencode/plugins/simple-memory/index.js)
{
  "plugins": [
    { "package": "./plugins/simple-memory", "options": { "maxChars": 4000, "autoCapture": true } }
  ]
}
```

| option | default | meaning |
|---|---|---|
| `maxChars` | `6000` | max characters of memory injected per request |
| `maxMemories` | `30` | max memories injected per request |
| `maxConstraints` | `10` | max constraints injected (true-mem's cap) |
| `autoCapture` | `true` | save "remember that …" prompts automatically |
| `recall` | `true` | add memories matching your latest message that did not fit in the block |
| `recallLimit` | `5` | max recalled memories per request |
| `nudge` | `true` | one-line hint to save lasting rules/decisions stated in your message |
| `mirror` | `true` | write the `MEMORY.md` mirror |
| `projectMemory` | `true` | set `false` to keep everything global |
| `dir` | config dir + `/memory` | where `memory.db` lives |

## OpenCode 2 API used

| need | OpenCode 2.x API |
|---|---|
| plugin entry | `export default { id, setup(ctx) }`: the object `Plugin.define()` returns. `Plugin.define` is an identity helper, so no `@opencode/plugin` import (and no `npm install`) is needed |
| tools | `ctx.tool.transform(editor => editor.add({ name, description, input: <JSON Schema>, execute, options: { codemode: false } }))` |
| context injection | `ctx.session.hook("context", event => event.system.push({ type: "text", text }))` |
| explicit capture | `ctx.session.hook("prompt", event => event.prompt.text)` |
| project root | `ctx.location.project.directory` |
| loading | direct `.js` files in `~/.config/opencode/plugins/` and `.opencode/plugins/` are discovered automatically |

Docs: <https://opencode.ai/docs/build/plugins/server/>, <https://opencode.ai/docs/build/plugins/migrate-v1/>, <https://opencode.ai/docs/plugins/>.

## Development

```bash
# from this directory (memory/)
bun test.mjs     # the runtime OpenCode 2 uses
node test.mjs    # Node 22.5+ (node:sqlite) works too

# from the repo root
bun memory/test.mjs
```

`test.mjs` is not needed at runtime. Only copy `memory.js`.

## Credits

- **[true-mem](https://github.com/rizal72/true-mem)** by rizal72 (MIT): the memory model ported here. That includes the classifications and their global/project split, the explicit-remember phrase lists, the Jaccard reconsolidation thresholds (0.85 duplicate / 0.7 conflict), constraint-first tiered injection with a constraint cap, and the dual `bun:sqlite` / `node:sqlite` driver approach.
- Ideas checked from [log0u7/opencode-memory](https://github.com/log0u7/opencode-memory) (FTS5 search, refusing secrets, deterministic injection for prompt caching) and [ApplauseLab/opencode-plugin-simple-memory](https://github.com/ApplauseLab/opencode-plugin-simple-memory) (opt-in explicit "remember" capture).

MIT License, see [LICENSE](../LICENSE).
