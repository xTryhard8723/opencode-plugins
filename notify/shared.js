// opencode-notify shared code: settings file, sound catalog, and the zero-dependency desktop notifier.
// Used by server.js (automatic notifications, tools) and tui.js (/notify settings dialog, test button).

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
// notifier (no shell, no string interpolation into commands)
// ---------------------------------------------------------------------------

const clean = (s, max) => {
  const t = String(s ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim()
  return t.length > max ? t.slice(0, max - 1) + "…" : t
}
const b64 = (s) => Buffer.from(String(s ?? ""), "utf8").toString("base64")

/**
 * PowerShell script for Windows. All user text (title, message, sound path) travels as base64 and is decoded inside
 * PowerShell, so nothing in a session title or prompt can break out of a string. Toast first (WinRT
 * ToastNotificationManager, PowerShell's registered AppUserModelID), BalloonTip fallback; sound through WPF
 * MediaPlayer (real 0.0-1.0 volume), SystemSounds / console beep fallback.
 */
export function windowsScript({ title, message, soundPath, volume, toast, sound }) {
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "function D([string]$s) { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($s)) }",
    `$title = D '${b64(title)}'`,
    `$msg = D '${b64(message)}'`,
    `$sound = D '${b64(soundPath || "")}'`,
    `$vol = ${(Math.max(0, Math.min(100, Number(volume) || 0)) / 100).toFixed(2)}`,
    `$wantToast = $${toast ? "true" : "false"}`,
    `$wantSound = $${sound ? "true" : "false"}`,
    "$script:balloon = $null",
    "if ($wantToast) {",
    "  $shown = $false",
    // WinRT type literals fail at compile time where WinRT is unavailable (PowerShell 7, old Windows): compile them
    // lazily from a string inside try, so a failure falls through to the BalloonTip instead of killing the script.
    "  $toastCode = @'",
    "[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]",
    "[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]",
    "$t = [Security.SecurityElement]::Escape($title); $m = [Security.SecurityElement]::Escape($msg)",
    "$xml = New-Object Windows.Data.Xml.Dom.XmlDocument",
    "$xml.LoadXml(\"<toast><visual><binding template='ToastGeneric'><text>$t</text><text>$m</text></binding></visual><audio silent='true'/></toast>\")",
    "$appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
    "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show([Windows.UI.Notifications.ToastNotification]::new($xml))",
    "'@",
    "  try { . ([ScriptBlock]::Create($toastCode)); $shown = $true } catch { }",
    "  if (-not $shown) {",
    "    $balloonCode = @'",
    "Add-Type -AssemblyName System.Windows.Forms, System.Drawing",
    "$script:balloon = New-Object System.Windows.Forms.NotifyIcon",
    "$script:balloon.Icon = [System.Drawing.SystemIcons]::Information",
    "$script:balloon.Visible = $true",
    "$script:balloon.ShowBalloonTip(5000, $title, $msg, [System.Windows.Forms.ToolTipIcon]::Info)",
    "'@",
    "    try { . ([ScriptBlock]::Create($balloonCode)) } catch { }",
    "  }",
    "}",
    "if ($wantSound -and $vol -gt 0) {",
    "  $played = $false",
    "  if ($sound -and (Test-Path -LiteralPath $sound)) {",
    "    try {",
    "      Add-Type -AssemblyName PresentationCore",
    "      $p = New-Object System.Windows.Media.MediaPlayer",
    "      $p.Volume = $vol",
    "      $p.Open([Uri]::new($sound))",
    "      $p.Play()",
    "      $w = 0; while (-not $p.NaturalDuration.HasTimeSpan -and $w -lt 30) { Start-Sleep -Milliseconds 100; $w++ }",
    "      $ms = 2500; if ($p.NaturalDuration.HasTimeSpan) { $ms = [int]$p.NaturalDuration.TimeSpan.TotalMilliseconds }",
    "      Start-Sleep -Milliseconds ([Math]::Min($ms + 250, 15000))",
    "      $p.Close(); $played = $true",
    "    } catch { }",
    "  }",
    "  if (-not $played) { try { [System.Media.SystemSounds]::Asterisk.Play(); Start-Sleep -Milliseconds 800 } catch { [console]::Beep(880, 200) } }",
    "}",
    "if ($script:balloon) { Start-Sleep -Seconds 6; try { $script:balloon.Dispose() } catch { } }",
  ].join("\r\n")
}

function hasBin(name, env = process.env) {
  const dirs = String(env.PATH || "").split(path.delimiter).filter(Boolean)
  return dirs.some((d) => existsSync(path.join(d, name)))
}

/**
 * Plans the commands for one notification. Pure (except PATH probing on Linux), so tests can check every platform.
 * Returns { commands: [{ cmd, args }], bell: boolean }.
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
    const script = windowsScript({ title: t, message: m, soundPath: file, volume: settings.volume, toast, sound })
    const encoded = Buffer.from(script, "utf16le").toString("base64")
    commands.push({ cmd: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-EncodedCommand", encoded] })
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

const history = []
export function recent() {
  return history.slice()
}

/**
 * Sends a notification without blocking OpenCode: every command is spawned detached, without a shell, and unref'd.
 * OPENCODE_NOTIFY_DRY_RUN=1 records the plan without running anything; OPENCODE_NOTIFY_LOG=<file> appends JSONL.
 */
export function send({ title, message, kind = "info", settings, env = process.env, platform = process.platform, force = false }) {
  const s = settings || loadSettings(env, platform)
  const entry = { at: new Date().toISOString(), kind, title: clean(title, 120), message: clean(message, 300) }
  if (!s.enabled && !force) return { ...entry, sent: false, reason: "disabled" }
  const p = plan({ title, message, settings: s, platform, env })
  const dry = onOff(env.OPENCODE_NOTIFY_DRY_RUN, false)
  const result = { ...entry, sent: true, dryRun: dry || undefined, mode: s.mode, volume: s.volume, sound: s.sound, commands: p.commands.map((c) => c.cmd), bell: p.bell || undefined }
  if (!dry) {
    for (const c of p.commands) {
      try {
        const child = spawn(c.cmd, c.args, { detached: true, stdio: "ignore", windowsHide: true, shell: false })
        child.on("error", () => {})
        child.unref()
      } catch {}
    }
    if (p.bell) {
      try {
        const fd = openSync("/dev/tty", "w")
        writeSync(fd, "\x07")
        closeSync(fd)
      } catch {}
    }
  }
  history.push(result)
  if (history.length > 20) history.shift()
  if (env.OPENCODE_NOTIFY_LOG) {
    try {
      appendFileSync(env.OPENCODE_NOTIFY_LOG, JSON.stringify({ ...result, plan: dry ? p.commands : undefined }) + "\n")
    } catch {}
  }
  return result
}

export function formatDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}
