// opencode-notify: desktop notification + sound when OpenCode finishes a longer turn, fails, or waits for you.
//
// Install the whole folder: ~/.config/opencode/plugins/notify/  (server.js + shared.js + tui.js)
//   server.js  automatic notifications + tools notify_test (self-test with diagnostics) / notify_status (this file)
//   tui.js     /notify settings dialog: on/off, mode, volume, sound picker, min duration, test button; /notify-test
//
// When it notifies (root sessions only; subagent child sessions stay quiet):
//   - a turn finished successfully and took at least `minSeconds` (default 5 s, 0 = always)
//   - a turn failed (provider/model error)                              (onError, default on)
//   - OpenCode waits for you: a permission prompt or a question form   (onInput, default on)
//   A turn you interrupted yourself never notifies.
//
// How (zero dependencies, nothing is ever passed through a shell):
//   Windows  %SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -EncodedCommand: WinRT toast with PowerShell's
//            registered AppUserModelID (fallback: tray BalloonTip) + sound (SoundPlayer.PlaySync at 100 %, WPF
//            MediaPlayer below; fallback SystemSounds / beep). All text is base64 inside the script, so titles/prompts
//            cannot inject. The script prints one NOTIFY <step>=<result> line per step and exits with the failure count.
//   macOS    osascript "display notification" (text passed as argv) + afplay -v <volume>
//   Linux    notify-send + paplay --volume (or canberra-gtk-play); terminal bell when neither exists
//   Processes run in the background (OpenCode never waits) but are NOT detached: on Windows a detached powershell.exe
//   has no console and exits without running anything. stdout/stderr/exit code are captured; failures go to
//   <config>/notify-errors.log, the OpenCode log, notify_status and the self-test, never silently nowhere.
//
// OpenCode 2 contract used here (verified against @opencode/cli 2.4.2 types and binary):
//   ctx.event.subscribe({ types, signal })   -> "session.execution.started" | ".succeeded" | ".failed" | ".interrupted",
//                                               "permission.asked", "form.created" (question tool)   { type, data }
//   ctx.session.hook("experimental.idle", e => { e.sessionID, e.background })  <- fallback "turn finished" signal
//   ctx.session.hook("prompt", ...)          <- turn start time for the fallback
//   ctx.session.get({ sessionID })           -> { title, parentID }   (parentID set = subagent child, skipped)
//   ctx.tool.transform(...) / ctx.session.hook("context", ...) for the tools and the soft toggle
//
// Settings: <config>/notify-settings.json, written by /notify. Environment variables give the defaults:
//   OPENCODE_NOTIFY_MIN_SECONDS (5)  OPENCODE_NOTIFY_SOUND on|off (on)  OPENCODE_NOTIFY_ON_ERROR on|off (on)
//   OPENCODE_NOTIFY_ON_INPUT on|off (on)  OPENCODE_NOTIFY_VOLUME 0-100 (75)  OPENCODE_NOTIFY_SOUND_NAME (sound id or .wav path)
//   OPENCODE_NOTIFY_DRY_RUN=1 (plan only, nothing is spawned)  OPENCODE_NOTIFY_LOG=<file> (JSONL of every notification)
//   OPENCODE_NOTIFY_APP_ID (Windows toast AppUserModelID)  OPENCODE_NOTIFY_ERROR_LOG=<file> (default <config>/notify-errors.log)

import { PLUGIN_ID as ID, loadSettings, send, recent, describeSettings, settingsPath, formatDuration, selfTest, onNotifyFailure, errorLogPath } from "./shared.js"

// ---------------------------------------------------------------------------
// opencode-plugin-manager:soft-toggle v1 (identical block in every plugin of this repo)
// The plugin manager (manager/tui.js, /pm) writes <opencode config dir>/plugins-state.json:
//   { "version": 1, "disabled": ["simple-memory", ...] }
// A plugin listed there stays loaded but goes quiet at once (no restart, next hook call): its hooks do nothing,
// its tools are removed from model requests and refuse to run. Re-enabling is just as instant.
// ---------------------------------------------------------------------------
import { statSync as pmStatSync, readFileSync as pmReadFileSync } from "node:fs"
import pmPath from "node:path"
import pmOs from "node:os"

const PM_TOGGLE = { mtime: "", file: "", disabled: new Set() }

export function pluginsStatePath(env = process.env) {
  if (env.OPENCODE_PLUGINS_STATE) return pmPath.resolve(env.OPENCODE_PLUGINS_STATE)
  const dir = env.OPENCODE_CONFIG_DIR
    ? pmPath.resolve(env.OPENCODE_CONFIG_DIR)
    : env.XDG_CONFIG_HOME
      ? pmPath.join(env.XDG_CONFIG_HOME, "opencode")
      : pmPath.join(pmOs.homedir(), ".config", "opencode")
  return pmPath.join(dir, "plugins-state.json")
}

/** True unless the plugin manager disabled this plugin id. Cheap: one stat() per call, JSON parsed only on change. */
export function pluginEnabled(id, env = process.env) {
  const file = pluginsStatePath(env)
  let stamp = "missing"
  try {
    const st = pmStatSync(file)
    stamp = `${st.mtimeMs}:${st.size}`
  } catch {}
  if (file !== PM_TOGGLE.file || stamp !== PM_TOGGLE.mtime) {
    PM_TOGGLE.file = file
    PM_TOGGLE.mtime = stamp
    let list = []
    if (stamp !== "missing") {
      try {
        list = JSON.parse(pmReadFileSync(file, "utf8")).disabled
      } catch {}
    }
    PM_TOGGLE.disabled = new Set(Array.isArray(list) ? list.map(String) : [])
  }
  return !PM_TOGGLE.disabled.has(id)
}

/** Forget the cached state (tests). */
export function resetPluginToggleCache() {
  PM_TOGGLE.mtime = ""
  PM_TOGGLE.file = ""
}

/** Wraps tool definitions so they refuse to run while the plugin is disabled. */
export function gateTools(id, tools) {
  return tools.map((tool) => ({
    ...tool,
    async execute(...args) {
      if (!pluginEnabled(id)) return { content: `[${id}] is disabled in the plugin manager (/pm). Ask the user to enable it.` }
      return tool.execute(...args)
    },
  }))
}

/** In a session "context" hook: drop this plugin's tools from the request while it is disabled. */
export function hideTools(event, names) {
  if (!event?.tools) return
  for (const name of names) delete event.tools[name]
}
// --------------------------- end soft-toggle v1 ----------------------------

const PLUGIN_ID = "notify"
const TOOL_NAMES = ["notify_test", "notify_status"]
const EVENT_TYPES = ["session.execution.started", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "permission.asked", "form.created"]

const unwrap = (r) => (r && typeof r === "object" && "data" in r && !("id" in r) ? r.data : r)

/**
 * The decision logic, independent of OpenCode (unit-tested): feed it events, it calls notify(kind, title, message).
 * sessionInfo(sessionID) -> Promise<{ title?, parentID? } | undefined>
 */
export function createWatcher({ notify, sessionInfo = async () => undefined, settings = () => loadSettings(), now = () => Date.now() }) {
  const started = new Map() // sessionID -> start ms
  const roots = new Map() // sessionID -> { root: boolean, title }
  const doneOnce = new Map() // sessionID -> start ms already notified (dedupe events + idle fallback)
  const stats = { events: 0, notified: 0, skippedShort: 0, skippedChild: 0, lastEventAt: undefined }

  async function info(sessionID) {
    if (!sessionID) return { root: true, title: "" }
    const cached = roots.get(sessionID)
    if (cached && cached.title) return cached
    let s
    try {
      s = unwrap(await sessionInfo(sessionID))
    } catch {}
    const v = { root: !s?.parentID, title: typeof s?.title === "string" ? s.title : "" }
    roots.set(sessionID, v)
    return v
  }

  async function done(sessionID) {
    const cfg = settings()
    if (!cfg.enabled) return
    const t0 = started.get(sessionID)
    if (t0 !== undefined && doneOnce.get(sessionID) === t0) return // already notified for this turn
    const ms = t0 === undefined ? 0 : now() - t0
    if (t0 !== undefined) doneOnce.set(sessionID, t0)
    started.delete(sessionID)
    if (ms < cfg.minSeconds * 1000) return void stats.skippedShort++
    const s = await info(sessionID)
    if (!s.root) return void stats.skippedChild++
    stats.notified++
    await notify("done", "OpenCode: done", `${s.title ? `${s.title} · ` : ""}finished in ${formatDuration(ms)}`)
  }

  async function onEvent(ev) {
    if (!ev || typeof ev.type !== "string") return
    stats.events++
    stats.lastEventAt = now()
    const d = ev.data || ev.properties || {}
    const sessionID = d.sessionID || d.form?.sessionID
    const cfg = settings()
    switch (ev.type) {
      case "session.execution.started":
        started.set(sessionID, now())
        return
      case "session.execution.succeeded":
        return done(sessionID)
      case "session.execution.failed": {
        started.delete(sessionID)
        if (!cfg.enabled || !cfg.onError) return
        const s = await info(sessionID)
        if (!s.root) return void stats.skippedChild++
        stats.notified++
        return notify("error", "OpenCode: error", `${s.title ? `${s.title} · ` : ""}${d.error?.message || d.error?.type || "the turn failed"}`)
      }
      case "session.execution.interrupted":
        started.delete(sessionID)
        return
      case "permission.asked": {
        if (!cfg.enabled || !cfg.onInput) return
        const s = await info(sessionID)
        stats.notified++
        const what = [d.action, Array.isArray(d.resources) ? d.resources[0] : ""].filter(Boolean).join(" ")
        return notify("permission", "OpenCode needs your approval", `${s.title ? `${s.title} · ` : ""}${d.message || what || "permission request"}`)
      }
      case "form.created": {
        if (!cfg.enabled || !cfg.onInput) return
        const s = await info(sessionID)
        stats.notified++
        return notify("question", "OpenCode has a question", `${s.title ? `${s.title} · ` : ""}${d.form?.title || "waiting for your answer"}`)
      }
    }
  }

  return {
    stats,
    onEvent,
    /** fallback when the event stream is unavailable */
    prompt(sessionID) {
      if (!started.has(sessionID)) started.set(sessionID, now())
    },
    idle(sessionID) {
      return done(sessionID)
    },
  }
}

export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    const controller = new AbortController()
    let streamOk = false
    const offFailure = onNotifyFailure((r) => console.error(`[${ID}] ${r.kind} notification failed: ${r.error} (details: ${errorLogPath()}; run notify_test or /notify-test)`))
    const watcher = createWatcher({
      settings: () => loadSettings(),
      sessionInfo: (sessionID) => ctx.session.get({ sessionID }),
      notify: async (kind, title, message) => {
        if (!pluginEnabled(PLUGIN_ID)) return
        send({ kind, title, message })
      },
    })

    await ctx.tool.transform((editor) => {
      for (const tool of gateTools(PLUGIN_ID, defineTools(watcher, () => streamOk))) editor.add({ ...tool, options: { codemode: false } })
    })

    await ctx.session.hook("context", async (event) => {
      if (!pluginEnabled(PLUGIN_ID)) hideTools(event, TOOL_NAMES)
    })

    // Primary signal: the event bus (turn finished / failed / waiting for permission or an answer).
    ;(async () => {
      try {
        for await (const ev of ctx.event.subscribe({ types: EVENT_TYPES, signal: controller.signal })) {
          if (ev?.type === "server.connected") continue
          streamOk = true
          if (!pluginEnabled(PLUGIN_ID)) continue
          watcher.onEvent(ev).catch(() => {})
        }
      } catch (error) {
        if (!controller.signal.aborted) console.error(`[${ID}] event stream unavailable, using the idle hook instead:`, error?.message ?? error)
      }
    })()

    // Fallback: experimental.idle runs when a session finished model work and is about to go idle.
    await ctx.session.hook("prompt", async (event) => {
      if (!streamOk && pluginEnabled(PLUGIN_ID)) watcher.prompt(event?.sessionID)
    })
    await ctx.session.hook("experimental.idle", async (event) => {
      if (streamOk || !pluginEnabled(PLUGIN_ID) || event?.background?.length) return
      await watcher.idle(event?.sessionID)
    })

    return () => {
      offFailure()
      controller.abort()
    }
  },
}

export function defineTools(watcher, streamOk = () => true) {
  return [
    {
      name: "notify_test",
      description: "Self-test of desktop notifications: shows one toast AND plays one sound right now (ignoring the mode setting), waits for the result and reports success or the exact error (PowerShell output, exit code, stderr). Use when the user asks to test or debug notifications; show the user the full report.",
      input: { type: "object", properties: { message: { type: "string", description: "Optional text for the test notification." } }, additionalProperties: false },
      async execute(input) {
        const r = await selfTest({ message: input?.message })
        return { content: r.text }
      },
    },
    {
      name: "notify_status",
      description: "Show the notification settings (/notify), whether the event stream is connected, counters and the last notifications sent.",
      input: { type: "object", properties: {}, additionalProperties: false },
      async execute() {
        const s = loadSettings()
        const st = watcher.stats
        const last = recent().slice(-8)
        return {
          content: [
            `settings (${settingsPath()}):`,
            describeSettings(s),
            `signal: ${streamOk() ? "event stream connected" : "idle-hook fallback (no events yet)"}; events seen ${st.events}; notified ${st.notified}; skipped short turns ${st.skippedShort}; skipped subagent sessions ${st.skippedChild}`,
            ...(last.length ? ["last notifications:", ...last.map((n) => `  ${n.at.slice(11, 19)}Z [${n.kind}] ${n.title} — ${n.message}${n.sent ? (n.dryRun ? " (dry run)" : n.ok === false ? ` (FAILED: ${n.error})` : n.ok ? " (ok)" : " (running)") : ` (not sent: ${n.reason})`}`)] : ["no notifications sent yet"]),
            `failures are logged to ${errorLogPath()}`,
          ].join("\n"),
        }
      },
    },
  ]
}
