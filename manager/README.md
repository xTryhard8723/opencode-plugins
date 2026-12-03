# plugin manager (`manager/`)

One switchboard for all your OpenCode 2.x plugins: type **`/pm`** in the TUI (or `ctrl+p` → *Plugin manager*),
pick a plugin, press **enter**, and it goes on or off **live, without a restart**. New plugins appear by
themselves: there is no list to edit.

```
Plugin manager — enter toggles                          Search plugins
Plugins
  ● guard            a safety and secret shield ...                  on · soft
  ● plugin-manager   opencode-plugin-manager (server side) ...       always on
  ○ simple-memory    selective, persistent cross-session memory      off · soft
  ● pulse            git time-travel checkpoints ...                 on · soft
  ● repo-index       instant navigation for huge multi-project ...   on · soft
  ● speed            smaller, faster model requests ...              on · soft
  ● some-npm-plugin                                                  on · hard
Features
  ● skill-router     Suggests the matching skill for each prompt     on · soft
                                                    ctrl+t toggle   ctrl+r refresh
```

## What OpenCode 2.4.2 really offers (checked in the binary and in the running TUI)

- **No plugin hook into `/settings`.** `/settings` is a fixed list of `cli.json` options, so nothing can add rows
  there. The closest native spot is a TUI plugin command, which is what `/pm` is: a slash command, a command
  palette entry and a `ui.dialog.select` list with key actions and toasts.
- **The built-in `/plugins` dialog** lists TUI and server plugins, but it can switch only **TUI** plugins on and
  off. Server plugins (memory, guard, pulse, ...) show status only. `/pm` fills that gap.
- **A plugin folder may contain `server.js` + `tui.js`.** OpenCode loads `server.js` on the server and, because
  the folder has a `tui.js`, the TUI loads that too (`features.tui: true` in `GET /api/plugin`). That is why
  the manager is a folder.
- **Native hard toggle:** a `"-<id>"` entry in the `plugins` array of `opencode.json(c)` removes a plugin; the
  plugin supervisor reloads within about 1 s (debounced file watcher). The manager uses this for plugins it
  does not know (npm packages, third-party files).
- New plugin files in a plugins folder are hot-discovered by OpenCode as well.

## Two kinds of toggle

| mode | used for | how | speed |
|---|---|---|---|
| **soft** | plugins that carry the `opencode-plugin-manager:soft-toggle` marker: memory, speed, guard, pulse, repo-index, auto-verify, notify, todo-tracker, the skill router (and anything you add the snippet to) | writes `<config>/plugins-state.json` (`{"version":1,"disabled":[...]}`); each plugin checks it on every hook call (one `stat()`, JSON re-read only when the file changed) | next model request / tool call |
| **hard** | any other plugin | adds or removes `"-<id>"` in the **global** `opencode.json` (or `opencode.jsonc`, comments kept) | ~1 s supervisor reload |

A soft-disabled plugin stays loaded but goes quiet: no injected context, no automatic actions, and its tools
are removed from the request (OpenCode itself then refuses a call with *"Tool is not available for this
request"*). If a call still reaches it, it answers *"disabled in the plugin manager (/pm)"*.

## Agent side (server plugin)

| tool | what it does |
|---|---|
| `plugins_list` | on/off, soft/hard and live load status of every plugin |
| `plugins_toggle` | switch one on/off when you ask the agent to. `guard` and `injection-guard` cannot be switched off by the agent (`OPENCODE_PLUGIN_MANAGER_PROTECT`, default `guard,injection-guard`), only by you in `/pm`; guard in turn blocks agent writes to `plugins-state.json` and `cli.json` |

**Skill router (automatic, toggleable as `skill-router`):** for each prompt it ranks your installed skills
against the prompt (skill name words weigh 2, description words 1; common Czech intents such as *nefunguje,
padá, pomalé, refaktor, zkontroluj* are mapped to English) and, only when a skill clearly fits, adds one short
`<skill-hint>` line naming the top one or two. Nothing is injected when nothing fits. The skill list is cached
for 60 s.

## Install

Copy the folder (only these three files are needed) into your plugins folder and restart OpenCode once:

```bash
mkdir -p ~/.config/opencode/plugins/manager
cp /tmp/opencode-plugins/manager/{server.js,shared.js,tui.js} ~/.config/opencode/plugins/manager/
opencode service restart
```

```powershell
$dest = Join-Path $HOME ".config\opencode\plugins\manager"
New-Item -ItemType Directory -Force -Path $dest | Out-Null
foreach ($f in "server.js","shared.js","tui.js") { Copy-Item "$env:TEMP\opencode-plugins\manager\$f" $dest -Force }
opencode service restart
```

## Making your own plugin soft-toggleable

Paste the block from [`toggle-snippet.js`](toggle-snippet.js) into your plugin file (it has no dependencies),
declare `const PLUGIN_ID = "<your id>"`, and:

```js
async setup(ctx) {
  await ctx.tool.transform((e) => { for (const t of gateTools(PLUGIN_ID, myTools)) e.add(t) })
  await ctx.session.hook("context", (event) => {
    if (!pluginEnabled(PLUGIN_ID)) return hideTools(event, myTools.map((t) => t.name))
    // ...normal work
  })
  await ctx.tool.hook("execute.before", (event) => { if (!pluginEnabled(PLUGIN_ID)) return /* ... */ })
}
```

The marker comment in the snippet is what makes `/pm` show the plugin as *soft*. Plugins without it still
appear and are toggled the hard way.

## Settings

| env | default | meaning |
|---|---|---|
| `OPENCODE_PLUGINS_STATE` | `<config>/plugins-state.json` | toggle state file (`<config>` = `OPENCODE_CONFIG_DIR`, else `$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode`) |
| `OPENCODE_PLUGIN_MANAGER_PROTECT` | `guard,injection-guard` | comma list of ids the agent may not switch off |

## Notes and limits

- The hard toggle edits the **global** config. Re-enabling removes the `"-id"` entry and leaves `"plugins": []`
  behind, which is harmless.
- The manager cannot switch itself off (remove the folder instead). The skill router is its feature and can be.
- Tested in `@opencode/cli` 2.4.2 on Linux, through the real TUI (tmux) and the API. Not tested on Windows or
  macOS.

## Development

```bash
bun manager/test.mjs    # node manager/test.mjs works too (Node 22+)
```
