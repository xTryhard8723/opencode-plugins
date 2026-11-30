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

Then type **`/notify-test`**. It shows one toast, plays one sound and then opens a dialog with the exact result
(see [Self-test and troubleshooting](#self-test-and-troubleshooting)). `/notify` → **▶ Send test notification** plays
exactly your current settings, and the agent can run the same self-test with the `notify_test` tool.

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
| ▶ Send test notification | plays exactly what you picked (also `ctrl+t` anywhere in the dialog); waits for the result: a toast on success, the diagnostics dialog on failure |

Saved to `~/.config/opencode/notify-settings.json`; the server side picks up changes on the next event, no restart.
The whole plugin can also be switched off live in `/pm` (soft toggle).

## How it shows the notification (no shell, no injection, never silent)

- **Windows:** one `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -NonInteractive
  -ExecutionPolicy Bypass -OutputFormat Text -EncodedCommand <base64 UTF-16LE>` per notification (Windows PowerShell
  5.1, which every Windows 10/11 has and which can load WinRT; `powershell.exe` from `PATH` if that path is missing).
  It runs in the background with a hidden console of its own; OpenCode never waits for it.
  - **Toast:** WinRT `ToastNotificationManager` with Windows PowerShell's registered AppUserModelID
    `{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe` (change it with
    `OPENCODE_NOTIFY_APP_ID` or `"appId"` in `notify-settings.json`). The notifier's `Setting` is checked first, so
    "notifications disabled for this app / for the user / by group policy" is reported instead of being dropped
    silently. On any failure a tray BalloonTip (`System.Windows.Forms.NotifyIcon`) is shown instead.
  - **Sound:** at 100 % volume a `.wav` plays with `System.Media.SoundPlayer.PlaySync()`. Below 100 % (or for other
    formats) WPF `MediaPlayer` plays it with a real `Volume` (0.0-1.0) and the process stays alive for the clip's
    length. On any error: `SystemSounds.Asterisk`, then `[console]::Beep`.
  - The script prints one `NOTIFY <step>=<result>` line per step (`host`, `toast`, `sound`, `done`) and exits with
    the number of failed steps. The plugin captures stdout, stderr and the exit code.
  - The title, message, sound path and app id travel as base64 inside the script and are decoded by PowerShell, so a
    session title or prompt can never inject a command.
- **macOS:** `osascript` `display notification` (text passed as arguments) + `afplay -v <volume>`.
- **Linux:** `notify-send` + `paplay --volume` (or `canberra-gtk-play`); terminal bell when neither exists.

## Self-test and troubleshooting

Run **`/notify-test`** in the TUI (also `/notify-selftest`, or `ctrl+p` → *Notification self-test*), or ask the agent
to run **`notify_test`**. It always shows one toast **and** plays one sound (whatever the mode setting says; at your
volume, or 100 % if muted), waits for PowerShell to finish and shows the result. A working Windows setup looks like:

```
Self-test (win32): toast + sound "Windows Notify System Generic" at 75%
RESULT: OK
powershell.exe: exit 0
  host: PowerShell 5.1.26100.2161, FullLanguage, Microsoft Windows NT 10.0.26100.0
  toast: ok (WinRT toast, app id {1AC14E77-...}\WindowsPowerShell\v1.0\powershell.exe, setting Enabled)
  sound: ok (MediaPlayer at volume 0.75, C:\Windows\Media\Windows Notify System Generic.wav)
```

On failure the first line is `RESULT: FAILED: ...` with the exact reason. Some common ones:

| report | meaning / fix |
|---|---|
| `toast: ... setting DisabledForApplication` / `DisabledForUser` | Windows Settings → System → Notifications: turn notifications on (globally and for *Windows PowerShell*) |
| `toast: ... DisabledByGroupPolicy` | notifications are disabled by your admin; the tray balloon fallback is used |
| toast `ok`, but nothing appears | *Do not disturb* / Focus is on: the toast goes straight to the notification center |
| `host: ... ConstrainedLanguage` with failures | PowerShell is locked down (AppLocker/WDAC) on this PC; WinRT and .NET calls are blocked |
| `exited with code ... without running the notification script` | PowerShell started but did not run the script (blocked by security software, or no console) |
| `could not run: ENOENT` | `powershell.exe` was not found |
| sound `ok (MediaPlayer ...)` but silent | set Volume to 100 % in `/notify` (uses `SoundPlayer`) and test again |

Every failure (also of automatic notifications) is appended to `~/.config/opencode/notify-errors.log`
(`OPENCODE_NOTIFY_ERROR_LOG`), written to the OpenCode log, and shown by `notify_status`.

## Tools

`notify_test` (self-test: toast + sound now, returns the full report) and `notify_status` (settings, event-stream
state, counters, last notifications with ok / FAILED).

## Environment variables (defaults; `/notify` settings win)

`OPENCODE_NOTIFY_MIN_SECONDS` (5) · `OPENCODE_NOTIFY_SOUND=on|off` (on) · `OPENCODE_NOTIFY_ON_ERROR=on|off` (on) ·
`OPENCODE_NOTIFY_ON_INPUT=on|off` (on) · `OPENCODE_NOTIFY_VOLUME` (75) · `OPENCODE_NOTIFY_SOUND_NAME` (sound id or path) ·
`OPENCODE_NOTIFY_DRY_RUN=1` (plan only, nothing is spawned) · `OPENCODE_NOTIFY_LOG=<file>` (JSONL of every notification) ·
`OPENCODE_NOTIFY_SETTINGS=<file>` (other settings file) · `OPENCODE_NOTIFY_APP_ID` (Windows toast AppUserModelID) ·
`OPENCODE_NOTIFY_ERROR_LOG=<file>` (failure log, default `~/.config/opencode/notify-errors.log`).

OpenCode also has its own terminal "attention" notifications (`attention.notifications` / `attention.sound` in the
TUI config, off by default). They go through the terminal (escape sequences), so they depend on your terminal;
this plugin talks to the OS directly. Use one or the other.

Tests: `bun notify/test.mjs` / `node notify/test.mjs`. Nothing is shown or played: process results are faked, and
if `pwsh` is installed the generated script is also run in a real PowerShell (where WinRT is missing, so every step
must report a clean failure).

## Changelog

- **1.0.1:** fixed "nothing happens on Windows". The process was spawned with `detached: true`, which on Windows
  starts `powershell.exe` with no console (`DETACHED_PROCESS`); Windows PowerShell then exits at once with code 0
  without running the script, and the plugin ignored its output, so it failed silently. It now runs with a hidden
  console, every step reports its result, failures are logged and shown, and `/notify-test` / `notify_test` give a
  full diagnosis. Also: absolute `powershell.exe` path, no `-WindowStyle Hidden`, toast `Setting` check, configurable
  app id, `SoundPlayer.PlaySync` at 100 % volume.
