// opencode-notify shared code: settings file, sound catalog, and the zero-dependency desktop notifier.
// Used by server.js (automatic notifications, tools) and tui.js (/notify settings dialog, test button, /notify-test).

import { spawn } from "node:child_process"
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, statSync, appendFileSync, openSync, writeSync, closeSync } from "node:fs"
import path from "node:path"
import os from "node:os"

export const PLUGIN_ID = "notify"

// ---------------------------------------------------------------------------
// settings: defaults <- environment variables <- <config>/notify-settings.json (written by /notify)
// ---------------------------------------------------------------------------

export const MODES = [
  { id: "toast+sound", title: "Toast + sound", description: "Desktop notification and a sound" },
  { id: "toast", title: "Notification only (silent)", description: "Only the Windows/desktop notification, no sound" },
  { id: "sound", title: "Sound only", description: "Only the sound, no notification popup" },
]
/** Windows PowerShell's AppUserModelID: registered on every Windows 10/11 install, so its toasts are not dropped. */
export const DEFAULT_APP_ID = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe"
export const VOLUMES = [100, 75, 50, 25, 10, 0]
export const MIN_SECONDS = [0, 3, 5, 15, 30, 60]

export const SOUNDS = {
  win32: [
    { id: "notify-generic", title: "Windows Notify System Generic", file: "Windows Notify System Generic.wav" },
    { id: "notify", title: "Windows Notify", file: "Windows Notify.wav" },
    { id: "notify-messaging", title: "Windows Notify Messaging", file: "Windows Notify Messaging.wav" },
    { id: "notify-email", title: "Windows Notify Email", file: "Windows Notify Email.wav" },
    { id: "notify-calendar", title: "Windows Notify Calendar", file: "Windows Notify Calendar.wav" },
    { id: "chimes", title: "Chimes", file: "chimes.wav" },
    { id: "chord", title: "Chord", file: "chord.wav" },
    { id: "ding", title: "Ding", file: "ding.wav" },
    { id: "tada", title: "Tada", file: "tada.wav" },
    { id: "exclamation", title: "Windows Exclamation", file: "Windows Exclamation.wav" },
    { id: "background", title: "Windows Background", file: "Windows Background.wav" },
    { id: "proximity", title: "Windows Proximity Notification", file: "Windows Proximity Notification.wav" },
    { id: "alarm", title: "Alarm 01", file: "Alarm01.wav" },
  ],
  darwin: ["Glass", "Ping", "Pop", "Purr", "Hero", "Funk", "Submarine", "Tink", "Blow", "Bottle", "Frog", "Morse", "Sosumi", "Basso"].map((n) => ({ id: n.toLowerCase(), title: n, file: `${n}.aiff` })),
  linux: [
    { id: "complete", title: "Complete", file: "complete.oga" },
    { id: "message", title: "Message", file: "message.oga" },
    { id: "message-new-instant", title: "New message", file: "message-new-instant.oga" },
    { id: "bell", title: "Bell", file: "bell.oga" },
    { id: "dialog-information", title: "Information", file: "dialog-information.oga" },
    { id: "dialog-warning", title: "Warning", file: "dialog-warning.oga" },
  ],
}

export function platformKey(platform = process.platform) {
  return platform === "win32" || platform === "darwin" ? platform : "linux"
}

export function soundList(platform = process.platform) {
  return SOUNDS[platformKey(platform)]
}

export function defaultSound(platform = process.platform) {
  return soundList(platform)[0].id
}

/** Absolute sound file for a sound id or a custom path. */
export function soundFile(sound, platform = process.platform, env = process.env) {
  if (!sound) return undefined
  const s = String(sound)
  if (/[\\/]/.test(s) || /\.(?:wav|mp3|aiff?|oga|ogg|wma)$/i.test(s)) return s // custom path
  const entry = soundList(platform).find((x) => x.id === s.toLowerCase()) || soundList(platform)[0]
  const key = platformKey(platform)
  if (key === "win32") return path.win32.join(env.WINDIR || env.SystemRoot || "C:\\Windows", "Media", entry.file)
  if (key === "darwin") return `/System/Library/Sounds/${entry.file}`
  return `/usr/share/sounds/freedesktop/stereo/${entry.file}`
}

export function soundTitle(sound, platform = process.platform) {
  const e = soundList(platform).find((x) => x.id === String(sound || "").toLowerCase())
  return e ? e.title : sound ? `custom: ${path.basename(String(sound))}` : "default"
}

export function configDir(env = process.env) {
  if (env.OPENCODE_CONFIG_DIR) return path.resolve(env.OPENCODE_CONFIG_DIR)
  return env.XDG_CONFIG_HOME ? path.join(env.XDG_CONFIG_HOME, "opencode") : path.join(os.homedir(), ".config", "opencode")
}

export function settingsPath(env = process.env) {
  return env.OPENCODE_NOTIFY_SETTINGS ? path.resolve(env.OPENCODE_NOTIFY_SETTINGS) : path.join(configDir(env), "notify-settings.json")
}

const onOff = (v, d) => (v === undefined || v === null || v === "" ? d : !/^(?:0|off|false|no|disabled?)$/i.test(String(v).trim()))
const clampNum = (v, d, lo, hi) => {
  const n = Number(v)
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d
}

export function defaults(env = process.env, platform = process.platform) {
  const soundOn = onOff(env.OPENCODE_NOTIFY_SOUND, true)
  return {
    version: 1,
    enabled: onOff(env.OPENCODE_NOTIFY, true),
    mode: soundOn ? "toast+sound" : "toast",
    volume: clampNum(env.OPENCODE_NOTIFY_VOLUME, 75, 0, 100),
    sound: env.OPENCODE_NOTIFY_SOUND_NAME || defaultSound(platform),
    minSeconds: clampNum(env.OPENCODE_NOTIFY_MIN_SECONDS, 5, 0, 86400),
    onError: onOff(env.OPENCODE_NOTIFY_ON_ERROR, true),
    onInput: onOff(env.OPENCODE_NOTIFY_ON_INPUT, true),
    appId: env.OPENCODE_NOTIFY_APP_ID || DEFAULT_APP_ID,
  }
}

/** Validates and fills a settings object. */
export function normalize(raw, base) {
  const s = { ...base }
  if (!raw || typeof raw !== "object") return s
  if (typeof raw.enabled === "boolean") s.enabled = raw.enabled
  if (MODES.some((m) => m.id === raw.mode)) s.mode = raw.mode
  if (raw.volume !== undefined) s.volume = clampNum(raw.volume, s.volume, 0, 100)
  if (typeof raw.sound === "string" && raw.sound.trim()) s.sound = raw.sound.trim()
  if (raw.minSeconds !== undefined) s.minSeconds = clampNum(raw.minSeconds, s.minSeconds, 0, 86400)
  if (typeof raw.onError === "boolean") s.onError = raw.onError
  if (typeof raw.onInput === "boolean") s.onInput = raw.onInput
  if (typeof raw.appId === "string" && raw.appId.trim()) s.appId = raw.appId.trim()
  return s
}

const cache = { file: "", stamp: "", value: undefined }
/** Effective settings. Cheap: one stat() per call, the file is parsed only when it changed. */
export function loadSettings(env = process.env, platform = process.platform) {
  const file = settingsPath(env)
  let stamp = "missing"
  try {
    const st = statSync(file)
    stamp = `${st.mtimeMs}:${st.size}`
  } catch {}
  if (cache.file === file && cache.stamp === stamp && cache.value) return { ...cache.value }
  let raw
  if (stamp !== "missing") {
    try {
      raw = JSON.parse(readFileSync(file, "utf8"))
    } catch {}
  }
  const value = normalize(raw, defaults(env, platform))
  Object.assign(cache, { file, stamp, value })
  return { ...value }
}

export function resetSettingsCache() {
  cache.stamp = ""
  cache.value = undefined
}

/** Applies a mutation and writes the settings file atomically. Returns the new settings. */
export function saveSettings(mutate, env = process.env, platform = process.platform) {
  const prev = loadSettings(env, platform)
  const next = { ...prev }
  mutate(next)
  const value = normalize(next, prev)
  const file = settingsPath(env)
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n")
  renameSync(tmp, file)
  resetSettingsCache()
  return value
}

export function describeSettings(s, platform = process.platform) {
  return [
    `enabled: ${s.enabled ? "on" : "off"}`,
    `mode: ${MODES.find((m) => m.id === s.mode)?.title || s.mode}`,
    `volume: ${s.volume === 0 ? "mute (0%)" : `${s.volume}%`}`,
    `sound: ${soundTitle(s.sound, platform)}`,
    `notify after turns longer than: ${s.minSeconds === 0 ? "0 s (always)" : `${s.minSeconds} s`}`,
    `on errors: ${s.onError ? "on" : "off"}`,
    `when OpenCode waits for you (permission / question): ${s.onInput ? "on" : "off"}`,
  ].join("\n")
}

// ---------------------------------------------------------------------------
// notifier (no shell, no string interpolation into commands, never silent about failures)
// ---------------------------------------------------------------------------

const clean = (s, max) => {
  const t = String(s ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim()
  return t.length > max ? t.slice(0, max - 1) + "…" : t
}
const b64 = (s) => Buffer.from(String(s ?? ""), "utf8").toString("base64")

/**
 * PowerShell script for Windows (Windows PowerShell 5.1). All user text (title, message, sound path, app id) travels as
 * base64 and is decoded inside PowerShell, so nothing in a session title or prompt can break out of a string.
 *
 * Every step reports one `NOTIFY <step>=<result>` line on stdout and the exit code is the number of failed steps, so
 * the caller can tell exactly what worked. Nothing is swallowed silently:
 *   toast  WinRT ToastNotificationManager with a registered AppUserModelID (default: Windows PowerShell's). The notifier's
 *          `Setting` is checked first (DisabledForApplication / DisabledForUser / DisabledByGroupPolicy are reported);
 *          on any failure a tray BalloonTip (System.Windows.Forms.NotifyIcon) is shown instead.
 *   sound  100 % volume + .wav: System.Media.SoundPlayer.PlaySync (synchronous, throws on a bad file).
 *          Lower volume or other formats: WPF MediaPlayer with Volume 0.0-1.0, kept alive for the clip's length.
 *          On any error: SystemSounds.Asterisk, then [console]::Beep.
 */
export function windowsScript({ title, message, soundPath, volume, toast, sound, appId = DEFAULT_APP_ID }) {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    "trap { [Console]::Error.WriteLine('NOTIFY fatal=' + $_); exit 90 }",
    "try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch { }",
    "function Get-NotifyText([string]$s) { if (-not $s) { return '' }; [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($s)) }",
    "function Write-NotifyStep([string]$k, [string]$v) { [Console]::Out.WriteLine('NOTIFY ' + $k + '=' + ($v -replace '[\\r\\n]+', ' ')) }",
    `$title = Get-NotifyText '${b64(title)}'`,
    `$msg = Get-NotifyText '${b64(message)}'`,
    `$sound = Get-NotifyText '${b64(soundPath || "")}'`,
    `$appId = Get-NotifyText '${b64(appId || DEFAULT_APP_ID)}'`,
    `$vol = ${(Math.max(0, Math.min(100, Number(volume) || 0)) / 100).toFixed(2)}`,
    `$wantToast = $${toast ? "true" : "false"}`,
    `$wantSound = $${sound ? "true" : "false"}`,
    "$failed = 0",
    "Write-NotifyStep 'host' ('PowerShell ' + $PSVersionTable.PSVersion + ', ' + $ExecutionContext.SessionState.LanguageMode + ', ' + [Environment]::OSVersion.VersionString)",
    "$script:balloon = $null",
    "if ($wantToast) {",
    "  $shown = $false; $why = ''",
    // WinRT type literals fail at parse time where WinRT is unavailable (PowerShell 7, Server Core): compile them
    // lazily from a string inside try, so a failure is reported and falls through to the BalloonTip.
    "  $toastCode = @'",
    "[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]",
    "[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]",
    "$t = [Security.SecurityElement]::Escape($title); $m = [Security.SecurityElement]::Escape($msg)",
    "$xml = New-Object Windows.Data.Xml.Dom.XmlDocument",
    "$xml.LoadXml(\"<toast><visual><binding template='ToastGeneric'><text>$t</text><text>$m</text></binding></visual><audio silent='true'/></toast>\")",
    "$notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId)",
    "$setting = 'Unknown'; try { $setting = [string]$notifier.Setting } catch { }",
    "if ($setting -ne 'Enabled' -and $setting -ne 'Unknown') { throw \"Windows blocks toasts for app id '$appId': $setting\" }",
    "$notifier.Show([Windows.UI.Notifications.ToastNotification]::new($xml))",
    "$setting",
    "'@",
    "  try { $st = & ([ScriptBlock]::Create($toastCode)); $shown = $true; Write-NotifyStep 'toast' ('ok (WinRT toast, app id ' + $appId + ', setting ' + $st + ')') } catch { $why = 'WinRT toast failed: ' + $_.Exception.Message }",
    "  if (-not $shown) {",
    "    try {",
    "      Add-Type -AssemblyName System.Windows.Forms, System.Drawing",
    "      $script:balloon = New-Object System.Windows.Forms.NotifyIcon",
    "      $script:balloon.Icon = [System.Drawing.SystemIcons]::Information",
    "      $script:balloon.Text = 'OpenCode'",
    "      $script:balloon.Visible = $true",
    "      $script:balloon.ShowBalloonTip(5000, $title, $(if ($msg) { $msg } else { ' ' }), [System.Windows.Forms.ToolTipIcon]::Info)",
    "      Write-NotifyStep 'toast' ('ok (tray balloon fallback; ' + $why + ')')",
    "    } catch { $failed++; Write-NotifyStep 'toast' ('FAILED: ' + $why + '; balloon fallback: ' + $_.Exception.Message) }",
    "  }",
    "}",
    "if ($wantSound -and $vol -gt 0) {",
    "  try {",
    "    if (-not $sound) { throw 'no sound file configured' }",
    "    if (-not (Test-Path -LiteralPath $sound)) { throw ('sound file not found: ' + $sound) }",
    "    $isWav = $sound -match '\\.wav$'",
    "    if ($vol -ge 1 -and $isWav) {",
    "      $sp = New-Object System.Media.SoundPlayer $sound",
    "      $sp.PlaySync(); $sp.Dispose()",
    "      Write-NotifyStep 'sound' ('ok (SoundPlayer, ' + $sound + ')')",
    "    } else {",
    "      Add-Type -AssemblyName PresentationCore",
    "      $ms = 3000",
    // WAV length from the header (byte rate at offset 28); MediaPlayer cannot report it without a dispatcher loop.
    "      if ($isWav) { try { $fs = [IO.File]::OpenRead($sound); try { $br = New-Object IO.BinaryReader($fs); $fs.Position = 28; $rate = $br.ReadInt32(); if ($rate -gt 0) { $ms = [int](($fs.Length - 44) * 1000 / $rate) } } finally { $fs.Close() } } catch { } }",
    "      $p = New-Object System.Windows.Media.MediaPlayer",
    "      $p.Volume = $vol",
    "      $p.Open([Uri]::new($sound))",
    "      $p.Play()",
    "      Start-Sleep -Milliseconds ([Math]::Min([Math]::Max($ms, 300) + 400, 15000))",
    "      $p.Close()",
    "      Write-NotifyStep 'sound' ('ok (MediaPlayer at volume ' + $vol + ', ' + $sound + ')')",
    "    }",
    "  } catch {",
    "    $why = $_.Exception.Message",
    "    try { [System.Media.SystemSounds]::Asterisk.Play(); Start-Sleep -Milliseconds 800; Write-NotifyStep 'sound' ('ok (SystemSounds fallback; ' + $why + ')') }",
    "    catch { try { [console]::Beep(880, 200); Write-NotifyStep 'sound' ('ok (beep fallback; ' + $why + ')') } catch { $failed++; Write-NotifyStep 'sound' ('FAILED: ' + $why + '; fallback: ' + $_.Exception.Message) } }",
    "  }",
    "}",
    "if ($script:balloon) { Start-Sleep -Seconds 6; try { $script:balloon.Dispose() } catch { } }",
    "Write-NotifyStep 'done' ('failed ' + $failed)",
    "exit $failed",
  ].join("\r\n")
}

/** Windows PowerShell 5.1 by absolute path (always present, has WinRT); `powershell.exe` from PATH as fallback. */
export function powershellPath(env = process.env) {
  return path.win32.join(env.SystemRoot || env.WINDIR || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
}

/** powershell.exe arguments for a script: -EncodedCommand takes base64 of the UTF-16LE script text. */
export function powershellArgs(script) {
  return ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-OutputFormat", "Text", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")]
}

function hasBin(name, env = process.env) {
  const dirs = String(env.PATH || "").split(path.delimiter).filter(Boolean)
  return dirs.some((d) => existsSync(path.join(d, name)))
}

/**
 * Plans the commands for one notification. Pure (except PATH probing on Linux), so tests can check every platform.
 * Returns { commands: [{ cmd, args, fallbackCmd?, expectReport? }], bell: boolean }.
 */
export function plan({ title, message, settings, platform = process.platform, env = process.env, probe = hasBin }) {
  const t = clean(title || "OpenCode", 120)
  const m = clean(message || "", 300)
  const toast = settings.mode !== "sound"
  const sound = settings.mode !== "toast" && settings.volume > 0
  const file = sound ? soundFile(settings.sound, platform, env) : undefined
  const key = platformKey(platform)
  const commands = []
  let bell = false
  if (key === "win32") {
    if (toast || sound) {
      const script = windowsScript({ title: t, message: m, soundPath: file, volume: settings.volume, toast, sound, appId: settings.appId || env.OPENCODE_NOTIFY_APP_ID || DEFAULT_APP_ID })
      commands.push({ cmd: powershellPath(env), fallbackCmd: "powershell.exe", args: powershellArgs(script), expectReport: true })
    }
  } else if (key === "darwin") {
    if (toast) commands.push({ cmd: "osascript", args: ["-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv)", "-e", "end run", t, m || " "] })
    if (sound) commands.push({ cmd: "afplay", args: ["-v", (settings.volume / 100).toFixed(2), file] })
  } else {
    if (toast) {
      if (probe("notify-send", env)) commands.push({ cmd: "notify-send", args: ["--app-name=OpenCode", "--", t, m] })
      else bell = true
    }
    if (sound) {
      if (probe("paplay", env)) commands.push({ cmd: "paplay", args: [`--volume=${Math.round((65536 * settings.volume) / 100)}`, file] })
      else if (probe("canberra-gtk-play", env)) commands.push({ cmd: "canberra-gtk-play", args: ["-f", file] })
      else bell = true
    }
  }
  return { commands, bell, title: t, message: m }
}

/** `NOTIFY key=value` lines printed by the Windows script -> { key: value }. */
export function parseReport(text) {
  const out = {}
  for (const line of String(text || "").split(/\r?\n/)) {
    const m = /^NOTIFY ([a-z]+)=(.*)$/.exec(line.trim())
    if (m) out[m[1]] = m[2].trim()
  }
  return out
}

/** Turns PowerShell's CLIXML error stream (if it ever appears) into plain text and trims it. */
export function cleanStderr(text, max = 1500) {
  let t = String(text || "")
  if (t.includes("#< CLIXML")) {
    t = [...t.matchAll(/<S S="Error">([\s\S]*?)<\/S>/g)].map((m) => m[1]).join("").replace(/_x000D__x000A_/g, "\n").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&") || t
  }
  t = t.trim()
  return t.length > max ? t.slice(0, max - 1) + "…" : t
}

/** Judges one finished process. Exported for tests. */
export function evaluate(c, { cmd, code, signal, stdout = "", stderr = "", error }) {
  const report = parseReport(stdout)
  const err = cleanStderr(stderr)
  const name = path.win32.basename(path.basename(String(cmd || c.cmd)))
  let problem
  if (error) problem = `${name} could not run: ${error}`
  else if (c.expectReport && !("done" in report)) problem = `${name} exited with code ${code ?? signal} without running the notification script${report.fatal ? ` (${report.fatal})` : ""}${err ? `: ${err}` : ""}`
  else if (code !== 0) {
    const failed = Object.entries(report).filter(([, v]) => /^FAILED/.test(v)).map(([k, v]) => `${k}: ${v}`)
    problem = failed.length ? failed.join("; ") : `${name} exited with code ${code ?? signal}${err ? `: ${err}` : ""}`
  }
  return { ok: !problem, cmd: name, code: code ?? null, report, stderr: err || undefined, error: problem }
}

const capText = (s) => (s.length > 20000 ? s.slice(-20000) : s)

/**
 * Runs one planned command and resolves (never rejects) with { ok, cmd, code, report, stderr, error }.
 * Not detached on purpose: on Windows `detached: true` means DETACHED_PROCESS, and powershell.exe without a console
 * exits at once (code 0) without running anything. With windowsHide and no inherited stdio the child gets its own
 * hidden console instead. stdout/stderr are captured so a failure is always visible.
 */
export function runCommand(c, { spawnImpl = spawn, timeoutMs = 30000 } = {}) {
  return new Promise((resolve) => {
    let settled = false
    let timer
    const finish = (r) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(r)
    }
    const start = (cmd, retried) => {
      let stdout = ""
      let stderr = ""
      let over = false
      const fail = (error) => {
        if (over) return
        over = true
        if (!retried && c.fallbackCmd && error?.code === "ENOENT") return start(c.fallbackCmd, true)
        finish(evaluate(c, { cmd, code: null, stdout, stderr, error: `${error?.code ? `${error.code} ` : ""}${error?.message ?? error}` }))
      }
      let child
      try {
        child = spawnImpl(cmd, c.args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, shell: false, detached: false })
      } catch (error) {
        return fail(error)
      }
      child.on("error", fail)
      child.stdout?.on("data", (d) => (stdout = capText(stdout + d)))
      child.stderr?.on("data", (d) => (stderr = capText(stderr + d)))
      child.on("close", (code, signal) => {
        if (over) return
        over = true
        finish(evaluate(c, { cmd, code, signal, stdout, stderr }))
      })
      clearTimeout(timer)
      timer = setTimeout(() => {
        try {
          child.kill()
        } catch {}
        over = true
        finish(evaluate(c, { cmd, code: null, stdout, stderr, error: `timed out after ${Math.round(timeoutMs / 1000)} s` }))
      }, timeoutMs)
    }
    start(c.cmd, false)
  })
}

const history = []
export function recent() {
  return history.slice()
}

const failureListeners = new Set()
/** Called with (result) whenever a notification fails. Returns an unsubscribe function. */
export function onNotifyFailure(fn) {
  failureListeners.add(fn)
  return () => failureListeners.delete(fn)
}

export function errorLogPath(env = process.env) {
  return env.OPENCODE_NOTIFY_ERROR_LOG ? path.resolve(env.OPENCODE_NOTIFY_ERROR_LOG) : path.join(configDir(env), "notify-errors.log")
}

/**
 * Sends a notification without blocking OpenCode: every command runs in the background, without a shell.
 * Returns the history entry at once; `result.outcome` (non-enumerable) is a Promise that resolves with
 * { ok, error?, runs: [...] } when the processes finished. Failures are also written to notify-errors.log,
 * kept in the history (notify_status) and passed to onNotifyFailure listeners.
 * OPENCODE_NOTIFY_DRY_RUN=1 records the plan without running anything; OPENCODE_NOTIFY_LOG=<file> appends JSONL.
 */
export function send({ title, message, kind = "info", settings, env = process.env, platform = process.platform, force = false, spawnImpl, timeoutMs }) {
  const s = settings || loadSettings(env, platform)
  const entry = { at: new Date().toISOString(), kind, title: clean(title, 120), message: clean(message, 300) }
  const withOutcome = (r, outcome) => Object.defineProperty(r, "outcome", { value: outcome, enumerable: false })
  if (!s.enabled && !force) return withOutcome({ ...entry, sent: false, reason: "disabled" }, Promise.resolve({ ok: true, skipped: true, runs: [] }))
  const p = plan({ title, message, settings: s, platform, env })
  const dry = onOff(env.OPENCODE_NOTIFY_DRY_RUN, false)
  const result = { ...entry, sent: true, dryRun: dry || undefined, mode: s.mode, volume: s.volume, sound: s.sound, commands: p.commands.map((c) => path.win32.basename(path.basename(c.cmd))), bell: p.bell || undefined }
  let outcome
  if (dry) outcome = Promise.resolve({ ok: true, dryRun: true, runs: [] })
  else {
    if (p.bell) {
      try {
        const fd = openSync("/dev/tty", "w")
        writeSync(fd, "\x07")
        closeSync(fd)
      } catch {}
    }
    outcome = Promise.all(p.commands.map((c) => runCommand(c, { spawnImpl, timeoutMs }))).then((runs) => {
      const bad = runs.filter((r) => !r.ok)
      const o = { ok: bad.length === 0, error: bad.map((r) => r.error).join(" | ") || undefined, runs }
      result.ok = o.ok
      if (!o.ok) {
        result.error = o.error
        try {
          mkdirSync(path.dirname(errorLogPath(env)), { recursive: true })
          appendFileSync(errorLogPath(env), JSON.stringify({ at: result.at, kind, title: result.title, error: o.error, runs }) + "\n")
        } catch {}
        for (const fn of failureListeners) {
          try {
            fn(result, o)
          } catch {}
        }
      }
      return o
    })
  }
  withOutcome(result, outcome)
  history.push(result)
  if (history.length > 20) history.shift()
  if (env.OPENCODE_NOTIFY_LOG) {
    try {
      appendFileSync(env.OPENCODE_NOTIFY_LOG, JSON.stringify({ ...result, plan: dry ? p.commands : undefined }) + "\n")
    } catch {}
  }
  return result
}

/** Human-readable report of one notification outcome (for notify_test and the TUI). */
export function formatOutcome(result, o) {
  if (!result.sent) return `not sent: ${result.reason}`
  if (o?.dryRun) return `dry run (OPENCODE_NOTIFY_DRY_RUN): nothing was spawned. Planned: ${result.commands.join(" + ") || (result.bell ? "terminal bell" : "nothing")}`
  const lines = [o?.ok ? "RESULT: OK" : `RESULT: FAILED: ${o?.error || "unknown error"}`]
  if (!o?.runs?.length) lines.push(result.bell ? "terminal bell only (no notify-send / paplay found)" : "nothing to run for this mode/volume")
  for (const r of o?.runs || []) {
    lines.push(`${r.cmd}: exit ${r.code ?? "-"}${r.ok ? "" : " (failed)"}`)
    for (const [k, v] of Object.entries(r.report || {})) if (k !== "done") lines.push(`  ${k}: ${v}`)
    if (r.stderr) lines.push(`  stderr: ${r.stderr}`)
  }
  return lines.join("\n")
}

/**
 * Self-test: one toast AND one sound (whatever the mode setting says; volume from the settings, 100 % if muted),
 * waits for the result and returns { ok, text, result, outcome }.
 */
export async function selfTest({ env = process.env, platform = process.platform, spawnImpl, timeoutMs, message } = {}) {
  const s = loadSettings(env, platform)
  const settings = { ...s, enabled: true, mode: "toast+sound", volume: s.volume > 0 ? s.volume : 100 }
  const result = send({ kind: "test", title: "OpenCode notification self-test", message: message || `Toast + ${soundTitle(settings.sound, platform)} at ${settings.volume}%`, settings, env, platform, force: true, spawnImpl, timeoutMs })
  const outcome = await result.outcome
  const head = `Self-test (${platformKey(platform)}): toast + sound "${soundTitle(settings.sound, platform)}" at ${settings.volume}%${s.mode !== "toast+sound" ? ` (your mode setting is "${s.mode}")` : ""}${s.enabled ? "" : "; automatic notifications are switched OFF in /notify"}`
  return { ok: !!outcome.ok, text: `${head}\n${formatOutcome(result, outcome)}${outcome.ok ? "" : `\nlogged to ${errorLogPath(env)}`}`, result, outcome }
}

export function formatDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}
