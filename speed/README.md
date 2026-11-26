# opencode-speed

Repository: <https://github.com/xTryhard8723/opencode-plugins>

This plugin lives in the [opencode-plugins](https://github.com/xTryhard8723/opencode-plugins) monorepo.

Smaller, faster model requests for **OpenCode 2.x**, in a single drop-in file.

Long OpenCode sessions get slow because every request re-sends the whole history: the same file read three times, an old 12 KB test log, a 10 KB `oldString` that never matched. This plugin removes that dead weight from the **outgoing request** (your saved session is never changed), and lets the agent edit by line range instead of re-typing code.

- **One file, zero setup.** Copy `speed.js` into your plugins folder. No `npm install`, no build step, no server, no API key, no extra model calls.
- **Context pruning.** Repeated tool calls, stale file reads, failed-call inputs and huge old outputs are replaced by short placeholders before each request.
- **Prompt-cache friendly.** Pruning happens in batches (only when at least ~5k tokens can be saved), so the provider's prompt cache is broken rarely instead of on every request.
- **Line-range edits.** The agent may write `oldString: "lines:55-64"` instead of repeating ten lines of code. Output tokens are the slowest part of a request.
- **Safe by design.** The newest results are never touched. Skills, questions and subagent results are never touched. A line range is only used when the file is byte-identical to what the agent last read.
- **Windows, macOS, Linux.** It only uses `node:path`, `node:fs/promises` and `node:crypto`. There are no shell commands or hard-coded paths.
- **Works next to [memory](../memory/README.md)** (`memory.js`). Both were tested together in OpenCode 2.4.2 and can sit in the same `plugins/` folder.

> The pruning strategies follow **[Dynamic Context Pruning](https://github.com/Tarquinen/opencode-dynamic-context-pruning)** (DCP) by Tarquinen. DCP is the most popular OpenCode context plugin, but it is AGPL-3.0 and installs from npm, so its ideas were re-implemented here from its documentation; no DCP code is used.
> Line-range edits are ported from **[OpenSlimedit](https://github.com/ASidorenkoCode/openslimedit)** by ASidorenkoCode (MIT), an OpenCode 1 plugin. See [Credits](#credits).

## Install

You need OpenCode 2.x. The plugin was tested with `@opencode/cli` 2.4.2.

1. Download the ZIP: <https://github.com/xTryhard8723/opencode-plugins/archive/refs/heads/main.zip>
2. Unzip it (it extracts to `opencode-plugins-main/`).
3. Copy **only `speed/speed.js`** into your OpenCode plugins folder:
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
Copy-Item (Join-Path $env:TEMP "opencode-plugins-main\speed\speed.js") $dest -Force
opencode service restart
```

### macOS / Linux (bash or zsh)

```bash
curl -L -o /tmp/opencode-plugins.zip https://github.com/xTryhard8723/opencode-plugins/archive/refs/heads/main.zip
unzip -o /tmp/opencode-plugins.zip -d /tmp
mkdir -p ~/.config/opencode/plugins
cp /tmp/opencode-plugins-main/speed/speed.js ~/.config/opencode/plugins/
opencode service restart
```

### One project only

Run this from the project root, after downloading and unzipping as above:

```bash
mkdir -p .opencode/plugins && cp /tmp/opencode-plugins-main/speed/speed.js .opencode/plugins/
```

```powershell
New-Item -ItemType Directory -Force -Path .opencode\plugins | Out-Null
Copy-Item (Join-Path $env:TEMP "opencode-plugins-main\speed\speed.js") .opencode\plugins\ -Force
```

If you set `OPENCODE_CONFIG_DIR` or `XDG_CONFIG_HOME`, use that config folder instead of `~/.config/opencode`.

### Uninstall

Delete `speed.js` from the plugins folder and restart OpenCode. The plugin stores nothing on disk.

To switch it off for one run without deleting it, start OpenCode with `OPENCODE_SPEED=off`. With the [plugin manager](../manager/README.md) installed, `/pm` switches it off and on live (no restart).

## What gets faster, and what does not

Be realistic about where the time goes:

| part of a request | what decides its speed | does this plugin help? |
|---|---|---|
| sending the history (prompt / prefill) | number of input tokens that are **not** already in the provider's prompt cache | **yes**, fewer input tokens per request in long sessions |
| writing the answer (output) | number of output tokens × model speed | **partly**, line-range edits mean fewer tokens to type |
| model speed, queueing, network | your provider and model | **no** |
| auto-compaction pauses | how fast the context fills up | **yes**, the context fills more slowly, so compaction happens later and less often |

In practice the effect grows with session length. A short session with a few distinct reads changes almost nothing (the edit-tool hint adds about 75 tokens). A long session that reads the same files again, re-runs tests and fails a few edits gets much smaller requests. In the test below, requests were up to **63–71 % smaller**.

### Prompt caching

Providers cache the start of a request and bill/serve cached tokens much faster. Changing an old message invalidates the cache from that point. DCP's README describes the same trade-off. This plugin keeps it small:

- decisions are **sticky**: once something is pruned it stays pruned the same way, so later requests share the same prefix;
- new pruning happens only in **batches** of at least `minBatchChars` (default 20 000 characters, about 5k tokens);
- tool descriptions and the system prompt are not changed (except one sentence added to the `edit` tool description, which is the same on every request).

In the end-to-end test, 12 of 15 consecutive requests kept a byte-identical prefix. The cache was broken 3 times, each time removing 35–60 KB.

## How it works

### Context pruning (every agent request)

The plugin hooks `ctx.session.hook("context")`, which OpenCode 2 runs right before every agent-loop model request. It replaces parts of the outgoing `event.messages` with new copies. The stored session, the UI and compaction still see the full history.

| strategy | what is replaced | what stays |
|---|---|---|
| `dedup` | the output of an older call identical to a later one (same tool and same input, key order ignored), for `read`, `glob`, `grep`, `list`, `shell`, `webfetch`, `websearch` | the newest result, verbatim |
| `stale` | the output of an older `read` of a file that a later successful `edit`/`write` changed | the edit, and any later read |
| `purgeErrors` | long string inputs (> 400 chars) of failed tool calls, such as an `oldString` that did not match | the call, its other arguments and the error message |
| `trim` | the middle of very large (> 8000 chars) older outputs of `shell`, `grep`, `glob`, `webfetch`, `websearch`, `execute` | the first 1500 and last 2500 characters (the verdict of a command is at the end) |

Rules that apply to every strategy:

- the **6 newest tool results are never pruned**;
- `skill`, `question`, `subagent`, `task` and todo results are never pruned. `read` output is never trimmed, only deduplicated or marked stale;
- every placeholder starts with `[speed]` and tells the model how to get the data back (read the file or re-run the call);
- tool-call and tool-result ids, order and pairing are untouched, so requests stay valid for OpenAI- and Anthropic-style APIs.

### Line-range edits

The `edit` tool description gets one extra sentence. It says that `oldString` may be `"lines:START-END"` (or `"lines:N"`), 1-based and inclusive, from the agent's latest Read. In that case `newString` is the full replacement for those lines.

Before the edit runs (`ctx.tool.hook("execute.before")`), the plugin:

1. checks that the agent **read this file in this session** and that the file is **byte-identical** to that read (SHA-1). Any later edit, write or outside change invalidates it. Otherwise the call fails with a clear message to read the file again, so stale line numbers can never change the wrong lines;
2. turns the range into the exact text of those lines. If that text is not unique in the file, it adds neighbouring lines on both sides until it is;
3. hands the exact `oldString`/`newString` to OpenCode's normal `edit` tool, so its CRLF handling, permissions and diff all apply.

Plain numbers such as `"55-64"` are **not** treated as ranges, so a literal `55-64` in your code is never misread. The original OpenSlimedit accepted plain numbers; the `lines:` prefix removes that ambiguity.

### Optional: shorter tool descriptions

`slimDescriptions: true` replaces the descriptions of `read`, `glob`, `grep`, `write`, `webfetch` and `websearch` with short versions written for OpenCode 2.4. This is the OpenSlimedit idea. It is **off by default**: OpenCode 2's descriptions are already lean, they are cached with the prompt, and they contain rules the model relies on (for example that read output has line-number prefixes).

## Options (optional)

The plugin works without configuration. If you want to change the defaults, load the plugin through `plugins` in `opencode.jsonc` with `options`. OpenCode only accepts directories there, so put `speed.js` in its own folder and rename it to `index.js`:

```jsonc
// ~/.config/opencode/opencode.jsonc   (speed.js copied to ~/.config/opencode/plugins/speed/index.js)
{
  "plugins": [
    { "package": "./plugins/speed", "options": { "minBatchChars": 12000, "protectRecent": 8 } }
  ]
}
```

| option | default | meaning |
|---|---|---|
| `prune` | `true` | master switch for all context pruning |
| `dedup` | `true` | collapse repeated identical tool calls to the newest result |
| `stale` | `true` | drop reads of files that were modified later |
| `purgeErrors` | `true` | drop long inputs of failed calls |
| `trim` | `true` | keep only head and tail of very large older outputs |
| `protectRecent` | `6` | newest tool results that are never pruned |
| `minBatchChars` | `20000` | prune only once at least this many characters can be saved (`0` = on every request, which breaks the prompt cache more often) |
| `trimAboveChars` | `8000` | older outputs longer than this are trimmed |
| `trimKeepHead` / `trimKeepTail` | `1500` / `2500` | characters kept at the start / end of a trimmed output |
| `errorInputAboveChars` | `400` | failed-call string inputs longer than this are dropped |
| `lineRangeEdit` | `true` | allow `oldString: "lines:A-B"` |
| `slimDescriptions` | `false` | shorter built-in tool descriptions (see above) |
| `enabled` | `true` | `false` turns the whole plugin off (same as `OPENCODE_SPEED=off`) |

Set `OPENCODE_SPEED_LOG=/path/to/file.jsonl` to log the size of each request before and after pruning.

## OpenCode 2 API used

| need | OpenCode 2.x API |
|---|---|
| plugin entry | `export default { id, setup(ctx) }`: the object `Plugin.define()` returns. `Plugin.define` is an identity helper, so no `@opencode/plugin` import (and no `npm install`) is needed |
| pruning | `ctx.session.hook("context", event => { event.messages = prunedCopy })`. The docs say "changes affect only the outgoing model call, not persisted history" |
| edit hint | `ctx.session.hook("context", event => { event.tools.edit.description += hint })` |
| line ranges | `ctx.tool.hook("execute.before", event => { event.input.oldString = exactText })`. Throwing fails the call with that message |
| read tracking | `ctx.tool.hook("execute.after", event => event.tool / event.input / event.status)` |
| loading | direct `.js` files in `~/.config/opencode/plugins/` and `.opencode/plugins/` are discovered automatically |

Docs: <https://opencode.ai/docs/build/plugins/server/>, <https://opencode.ai/docs/build/plugins/migrate-v1/>, <https://opencode.ai/docs/plugins/>.

## Test results

Tested with the real `@opencode/cli` 2.4.2 binary against a local mock model server, with `memory.js` (simple-memory) loaded at the same time. Both plugins report `"status": "active"` in `GET /api/plugin`. The scripted session reads the same 400-line file several times, runs `seq 1 3000` twice, makes one exact edit and one failing 12 KB edit, runs grep/glob, makes two line-range edits and one rejected stale range:

| | without plugin | with plugin |
|---|---|---|
| OpenAI-compatible: message characters over 16 requests | 1 469 193 | 1 023 080 (**−30 %**) |
| OpenAI-compatible: last request | 136 426 | 50 002 (**−63 %**) |
| Anthropic-compatible: message characters over 16 requests | 1 257 834 | 801 520 (**−36 %**) |
| Anthropic-compatible: last request | 123 074 | 36 195 (**−71 %**) |
| invalid tool-call / tool-result pairs | 0 | 0 |
| short session with distinct reads | 88 576 | 88 594 (unchanged, no cache break) |

Line-range edits changed exactly the requested lines. A range sent after the file had changed was rejected, and nothing was written. Pruning takes about 1.5 ms per request for a 1.3 MB history.

## Development

```bash
# from this directory (speed/)
bun test.mjs     # the runtime OpenCode 2 uses
node test.mjs    # Node 22+ works too

# from the repo root
bun speed/test.mjs
```

`test.mjs` is not needed at runtime. Only copy `speed.js`.

## Credits

- **[Dynamic Context Pruning](https://github.com/Tarquinen/opencode-dynamic-context-pruning)** by Tarquinen (AGPL-3.0): the pruning ideas followed here. These are deduplicating identical tool calls down to the newest output, purging inputs of failed calls, replacing content only in the outgoing request, and the prompt-cache trade-off. They were re-implemented from its README; no code was copied. DCP also has an LLM-driven `compress` tool that this plugin does not have. If you want that, install DCP itself (`opencode plugin add @tarquinen/opencode-dcp@latest`).
- **[OpenSlimedit](https://github.com/ASidorenkoCode/openslimedit)** by ASidorenkoCode (MIT): line-range edit expansion and shortened tool descriptions, ported to OpenCode 2.4 tool names (`path`, `shell`). This port adds the `lines:` prefix, the freshness check and uniqueness expansion. Its read-output compaction is not ported, because OpenCode 2 read output no longer has the `<path>`/`<type>` wrapper it removed. The community V2 port [tser239/openslimedit-v2](https://github.com/tser239/openslimedit-v2) was also checked.

MIT License, see [LICENSE](../LICENSE).
