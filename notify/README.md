# notify

Desktop notification + sound when OpenCode finishes a longer turn, fails, or waits for you, for **OpenCode 2.x**.
No dependencies. Start a long task, switch to another window, and Windows tells you when it is done.

Install the folder (all three files) and restart OpenCode once:

```powershell
$dest = Join-Path $HOME ".config\opencode\plugins\notify"
New-Item -ItemType Directory -Force -Path $dest | Out-Null
foreach ($f in "server.js","shared.js","tui.js") { Copy-Item "$env:TEMP\opencode-plugins\notify\$f" $dest -Force }
opencode service restart
```

```bash
mkdir -p ~/.config/opencode/plugins/notify
cp /tmp/opencode-plugins/notify/{server.js,shared.js,tui.js} ~/.config/opencode/plugins/notify/
opencode service restart
```

Then type **`/notify`** and pick **▶ Send test notification** (or ask the agent to run `notify_test`).

## When it notifies

| event | default |
|---|---|
| a turn finished and took at least *min duration* | on, 5 s (`0s` = always) |
| a turn failed (model/provider error) | on |
| OpenCode waits for you: a permission prompt or a question | on |
| a turn you interrupted yourself, subagent child sessions | never |

Signals (verified in `@opencode/cli` 2.4.2): the plugin event bus `ctx.event.subscribe()` with
`session.execution.started/succeeded/failed/interrupted`, `permission.asked` and `form.created`; the
`session.hook("experimental.idle")` hook is the fallback when the event stream is unavailable.

## `/notify` settings (TUI)

`/notify` (also `/notifications`, or `ctrl+p` → *Notification settings*) opens a list; enter changes the selected row:

| row | choices |
|---|---|
| Enabled | On / Off |
| Mode | Toast + sound · Notification only (silent) · Sound only |
| Volume | 100 % · 75 % · 50 % · 25 % · 10 % · Mute (0 %) |
| Sound | Windows: Windows Notify System Generic, Windows Notify, Notify Messaging, Notify Email, Notify Calendar, Chimes, Chord, Ding, Tada, Windows Exclamation, Windows Background, Proximity Notification, Alarm 01 (from `C:\Windows\Media`); macOS: Glass, Ping, Pop, Purr, Hero, ...; Linux: freedesktop sounds; or **Custom file…** (any `.wav` path). `ctrl+t` previews the highlighted sound |
| Notify after turns longer than | 0 s (always) · 3 s · 5 s · 15 s · 30 s · 60 s |
| On errors / When OpenCode waits for you | On / Off |
| ▶ Send test notification | plays exactly what you picked (also `ctrl+t` anywhere in the dialog) |

Saved to `~/.config/opencode/notify-settings.json`; the server side picks up changes on the next event, no restart.
The whole plugin can also be switched off live in `/pm` (soft toggle).

## How it shows the notification (no shell, no injection)

- **Windows:** one hidden `powershell.exe -EncodedCommand` per notification, spawned detached. A WinRT toast
  (PowerShell's registered app id) with its own audio muted; fallback: a tray BalloonTip. The sound is played by WPF
  `MediaPlayer` with a real `Volume` (0.0-1.0), fallback `SystemSounds` / console beep. The title, message and sound
  path travel as base64 inside the script and are decoded by PowerShell, so a session title or prompt can never
  inject a command.
- **macOS:** `osascript` `display notification` (text passed as arguments) + `afplay -v <volume>`.
- **Linux:** `notify-send` + `paplay --volume` (or `canberra-gtk-play`); terminal bell when neither exists.

## Tools

`notify_test` (send a test now) and `notify_status` (settings, event-stream state, counters, last notifications).

## Environment variables (defaults; `/notify` settings win)

`OPENCODE_NOTIFY_MIN_SECONDS` (5) · `OPENCODE_NOTIFY_SOUND=on|off` (on) · `OPENCODE_NOTIFY_ON_ERROR=on|off` (on) ·
`OPENCODE_NOTIFY_ON_INPUT=on|off` (on) · `OPENCODE_NOTIFY_VOLUME` (75) · `OPENCODE_NOTIFY_SOUND_NAME` (sound id or path) ·
`OPENCODE_NOTIFY_DRY_RUN=1` (plan only, nothing is spawned) · `OPENCODE_NOTIFY_LOG=<file>` (JSONL of every notification) ·
`OPENCODE_NOTIFY_SETTINGS=<file>` (other settings file).

OpenCode also has its own terminal "attention" notifications (`attention.notifications` / `attention.sound` in the
TUI config, off by default). They go through the terminal (escape sequences), so they depend on your terminal;
this plugin talks to the OS directly. Use one or the other.

Tests: `bun notify/test.mjs` / `node notify/test.mjs` (dry run, nothing is shown).
