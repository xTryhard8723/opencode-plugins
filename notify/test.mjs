// Self-contained tests. Run with `bun test.mjs` or `node test.mjs` (Node 22+). Nothing is spawned (dry run).
import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises"
import plugin, { createWatcher, resetPluginToggleCache } from "./server.js"
import tui, { mainOptions, soundOptions, createNotifyDialog } from "./tui.js"
import { plan, windowsScript, loadSettings, saveSettings, resetSettingsCache, soundFile, defaults, send, formatDuration } from "./shared.js"

const runtime = typeof globalThis.Bun !== "undefined" ? `bun ${Bun.version}` : `node ${process.version}`
let passed = 0
const test = async (name, fn) => {
  try {
    await fn()
    passed++
    console.log(`ok   ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}\n`, error)
    process.exitCode = 1
  }
}
const dir = await mkdtemp(path.join(os.tmpdir(), "notify-"))
const env = { OPENCODE_NOTIFY_SETTINGS: path.join(dir, "notify-settings.json"), OPENCODE_NOTIFY_DRY_RUN: "1", PATH: "" }
process.env.OPENCODE_NOTIFY_SETTINGS = env.OPENCODE_NOTIFY_SETTINGS
process.env.OPENCODE_NOTIFY_DRY_RUN = "1"
process.env.OPENCODE_PLUGINS_STATE = path.join(dir, "plugins-state.json")

await test("defaults from env vars, settings file wins", () => {
  const d = defaults({ OPENCODE_NOTIFY_MIN_SECONDS: "0", OPENCODE_NOTIFY_SOUND: "off", OPENCODE_NOTIFY_ON_ERROR: "off" }, "win32")
  assert.equal(d.minSeconds, 0)
  assert.equal(d.mode, "toast")
  assert.equal(d.onError, false)
  assert.equal(defaults({}, "win32").minSeconds, 5)
  const s = saveSettings((x) => Object.assign(x, { volume: 25, mode: "sound", sound: "tada", minSeconds: 3 }), env, "win32")
  assert.equal(s.volume, 25)
  resetSettingsCache()
  const back = loadSettings({ ...env, OPENCODE_NOTIFY_MIN_SECONDS: "30" }, "win32")
  assert.deepEqual([back.volume, back.mode, back.sound, back.minSeconds], [25, "sound", "tada", 3])
  saveSettings((x) => Object.assign(x, { volume: 999, mode: "nonsense" }), env, "win32")
  assert.equal(loadSettings(env, "win32").volume, 100)
  assert.equal(loadSettings(env, "win32").mode, "sound")
})

await test("Windows: one hidden powershell -EncodedCommand, toast + MediaPlayer volume, no injection", () => {
  const evil = `'; Remove-Item C:\\ -Recurse; $(calc) "\`n`
  const p = plan({ title: evil, message: "<toast>&amp; done", settings: { mode: "toast+sound", volume: 50, sound: "chimes", enabled: true }, platform: "win32", env: { WINDIR: "C:\\Windows" } })
  assert.equal(p.commands.length, 1)
  const { cmd, args } = p.commands[0]
  assert.equal(cmd, "powershell.exe")
  assert.deepEqual(args.slice(0, 7), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-EncodedCommand"])
  const script = Buffer.from(args[7], "base64").toString("utf16le")
  assert.ok(!script.includes("Remove-Item"), "title must only appear base64-encoded")
  assert.ok(!script.includes("<toast>&amp;"))
  assert.match(script, /ToastNotificationManager/)
  assert.match(script, /NotifyIcon/)
  assert.match(script, /MediaPlayer/)
  assert.match(script, /\$vol = 0\.50/)
  const b64s = [...script.matchAll(/D '([A-Za-z0-9+/=]*)'/g)].map((m) => Buffer.from(m[1], "base64").toString("utf8"))
  assert.equal(b64s[0], evil.replace(/\s+/g, " ").trim())
  assert.equal(b64s[2], "C:\\Windows\\Media\\chimes.wav")
  const silent = Buffer.from(plan({ title: "t", message: "m", settings: { mode: "toast", volume: 50, sound: "chimes" }, platform: "win32", env: {} }).commands[0].args[7], "base64").toString("utf16le")
  assert.match(silent, /\$wantSound = \$false/)
  assert.match(windowsScript({ title: "a", message: "b", volume: 0, toast: false, sound: true }), /\$wantToast = \$false/)
})

await test("macOS and Linux commands (argv only, volume mapped)", () => {
  const mac = plan({ title: "T", message: "M", settings: { mode: "toast+sound", volume: 75, sound: "glass" }, platform: "darwin", env: {} })
  assert.deepEqual(mac.commands.map((c) => c.cmd), ["osascript", "afplay"])
  assert.deepEqual(mac.commands[0].args.slice(-2), ["T", "M"])
  assert.deepEqual(mac.commands[1].args, ["-v", "0.75", "/System/Library/Sounds/Glass.aiff"])
  const lin = plan({ title: "T", message: "M", settings: { mode: "toast+sound", volume: 50, sound: "complete" }, platform: "linux", env: {}, probe: (b) => b !== "canberra-gtk-play" })
  assert.deepEqual(lin.commands.map((c) => c.cmd), ["notify-send", "paplay"])
  assert.deepEqual(lin.commands[1].args, ["--volume=32768", "/usr/share/sounds/freedesktop/stereo/complete.oga"])
  const bare = plan({ title: "T", message: "M", settings: { mode: "toast+sound", volume: 50, sound: "complete" }, platform: "linux", env: {}, probe: () => false })
  assert.equal(bare.commands.length, 0)
  assert.equal(bare.bell, true)
  assert.equal(plan({ title: "T", message: "M", settings: { mode: "sound", volume: 0, sound: "x" }, platform: "darwin", env: {} }).commands.length, 0)
  assert.equal(soundFile("D:\\snd\\my.wav", "win32"), "D:\\snd\\my.wav")
})

await test("watcher: done after min duration, short turns quiet, errors, permission, question, subagents quiet", async () => {
  let t = 0
  const sent = []
  let cfg = { ...defaults({}, "win32"), minSeconds: 5 }
  const w = createWatcher({
    now: () => t,
    settings: () => cfg,
    sessionInfo: async (id) => (id === "child" ? { data: { id, parentID: "root", title: "sub" } } : { id, title: "Fix login bug" }),
    notify: async (kind, title, message) => sent.push({ kind, title, message }),
  })
  await w.onEvent({ type: "session.execution.started", data: { sessionID: "s1" } })
  t = 2000
  await w.onEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } })
  assert.equal(sent.length, 0)
  await w.onEvent({ type: "session.execution.started", data: { sessionID: "s1" } })
  t = 2000 + 75000
  await w.onEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } })
  assert.deepEqual(sent.pop(), { kind: "done", title: "OpenCode: done", message: "Fix login bug · finished in 1m 15s" })
  await w.idle("s1") // fallback after the event: no duplicate
  assert.equal(sent.length, 0)
  await w.onEvent({ type: "session.execution.started", data: { sessionID: "child" } })
  t += 60000
  await w.onEvent({ type: "session.execution.succeeded", data: { sessionID: "child" } })
  assert.equal(sent.length, 0)
  await w.onEvent({ type: "session.execution.failed", data: { sessionID: "s1", error: { type: "api", message: "429 rate limited" } } })
  assert.match(sent.pop().message, /429 rate limited/)
  await w.onEvent({ type: "permission.asked", data: { sessionID: "s1", action: "shell", resources: ["rm -rf build"] } })
  assert.equal(sent.pop().kind, "permission")
  await w.onEvent({ type: "form.created", data: { form: { sessionID: "s1", title: "Which branch?" } } })
  assert.match(sent.pop().message, /Which branch\?/)
  await w.onEvent({ type: "session.execution.started", data: { sessionID: "s1" } })
  await w.onEvent({ type: "session.execution.interrupted", data: { sessionID: "s1", reason: "user" } })
  assert.equal(sent.length, 0)
  cfg = { ...cfg, onError: false, onInput: false, minSeconds: 0 }
  await w.onEvent({ type: "session.execution.failed", data: { sessionID: "s1", error: { message: "x" } } })
  await w.onEvent({ type: "permission.asked", data: { sessionID: "s1" } })
  assert.equal(sent.length, 0)
  await w.onEvent({ type: "session.execution.started", data: { sessionID: "s1" } })
  await w.onEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } })
  assert.equal(sent.pop().kind, "done") // minSeconds 0 = always
  cfg = { ...cfg, enabled: false }
  await w.onEvent({ type: "session.execution.started", data: { sessionID: "s1" } })
  t += 99999
  await w.onEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } })
  assert.equal(sent.length, 0)
})

await test("send(): dry run records, disabled skips, log file", async () => {
  const log = path.join(dir, "log.jsonl")
  const r = send({ kind: "done", title: "T", message: "M", settings: { ...defaults({}, "linux"), enabled: true }, env: { ...env, OPENCODE_NOTIFY_LOG: log }, platform: "linux" })
  assert.equal(r.sent, true)
  assert.equal(r.dryRun, true)
  assert.match(await readFile(log, "utf8"), /"kind":"done"/)
  assert.equal(send({ title: "T", message: "M", settings: { ...defaults({}, "linux"), enabled: false }, env }).sent, false)
  assert.equal(formatDuration(3_725_000), "1h 2m")
})

await test("plugin setup: tools, event stream drives notifications, soft toggle", async () => {
  resetPluginToggleCache()
  resetSettingsCache()
  await rm(env.OPENCODE_NOTIFY_SETTINGS, { force: true })
  process.env.OPENCODE_NOTIFY_MIN_SECONDS = "0"
  const log = path.join(dir, "plugin.jsonl")
  process.env.OPENCODE_NOTIFY_LOG = log
  const tools = []
  const hooks = {}
  const queue = []
  let wake
  const ctx = {
    options: {},
    tool: { transform: async (fn) => fn({ add: (x) => tools.push(x) }), hook: async (n, fn) => (hooks["tool." + n] = fn) },
    session: { hook: async (n, fn) => (hooks["session." + n] = fn), get: async ({ sessionID }) => ({ id: sessionID, title: "My task" }) },
    event: {
      subscribe: ({ signal }) => ({
        async *[Symbol.asyncIterator]() {
          yield { type: "server.connected" }
          while (!signal.aborted) {
            if (queue.length) yield queue.shift()
            else await new Promise((r) => (wake = r))
          }
        },
      }),
    },
  }
  const push = async (ev) => {
    queue.push(ev)
    wake?.()
    await new Promise((r) => setTimeout(r, 20))
  }
  const cleanup = await plugin.setup(ctx)
  try {
    assert.deepEqual(tools.map((t) => t.name).sort(), ["notify_status", "notify_test"])
    await push({ type: "session.execution.started", data: { sessionID: "a" } })
    await push({ type: "session.execution.succeeded", data: { sessionID: "a" } })
    assert.match(await readFile(log, "utf8"), /My task · finished in 0s/)
    assert.match((await tools.find((t) => t.name === "notify_status").execute({})).content, /event stream connected[\s\S]*\[done\] OpenCode: done/)
    assert.match((await tools.find((t) => t.name === "notify_test").execute({})).content, /Test notification sent \(dry run/)
    await writeFile(process.env.OPENCODE_PLUGINS_STATE, JSON.stringify({ version: 1, disabled: ["notify"] }))
    const before = (await readFile(log, "utf8")).split("\n").length
    await push({ type: "session.execution.started", data: { sessionID: "a" } })
    await push({ type: "session.execution.succeeded", data: { sessionID: "a" } })
    assert.equal((await readFile(log, "utf8")).split("\n").length, before)
    const ev = { tools: { notify_test: {}, notify_status: {}, read: {} } }
    await hooks["session.context"](ev)
    assert.deepEqual(Object.keys(ev.tools), ["read"])
  } finally {
    cleanup()
    wake?.()
    delete process.env.OPENCODE_NOTIFY_MIN_SECONDS
    delete process.env.OPENCODE_NOTIFY_LOG
    await writeFile(process.env.OPENCODE_PLUGINS_STATE, JSON.stringify({ version: 1, disabled: [] }))
    resetPluginToggleCache()
  }
})

await test("TUI /notify: command registered; dialog edits every setting and saves the file; test button", async () => {
  resetSettingsCache()
  await rm(env.OPENCODE_NOTIFY_SETTINGS, { force: true })
  let layer
  const answers = []
  const toasts = []
  const ctx = {
    keymap: { layer: (f) => (layer = f()) },
    ui: {
      toast: { show: (t) => toasts.push(t) },
      dialog: {
        select: async (o) => {
          const a = answers.shift()
          if (typeof a === "function") return a(o)
          return a
        },
        prompt: async () => "C:\\sounds\\done.wav",
        clear: () => {},
      },
    },
  }
  tui.setup(ctx)
  const cmd = layer.commands[0]
  assert.equal(cmd.slash.name, "notify")
  assert.equal(cmd.palette, true)
  const d = createNotifyDialog(ctx, { platform: "win32", env })
  // enabled -> off, mode -> toast, volume -> 10, sound -> tada, min -> 30, onError -> off, custom sound, test, escape
  answers.push("enabled", "mode", "toast", "volume", 10, "sound", "tada", "minSeconds", 30, "onError", "sound", "__custom__", (o) => {
    assert.ok(o.options.some((x) => x.title === "Enabled: Off"))
    assert.ok(o.options.some((x) => x.title === "Volume: 10%"))
    return "test"
  }, undefined)
  await d.open()
  const saved = JSON.parse(await readFile(env.OPENCODE_NOTIFY_SETTINGS, "utf8"))
  assert.deepEqual({ enabled: saved.enabled, mode: saved.mode, volume: saved.volume, sound: saved.sound, minSeconds: saved.minSeconds, onError: saved.onError }, { enabled: false, mode: "toast", volume: 10, sound: "C:\\sounds\\done.wav", minSeconds: 30, onError: false })
  assert.match(toasts.at(-1).message, /dry run/)
  assert.equal(mainOptions(saved, "win32").length, 8)
  assert.match(soundOptions(saved, "win32").at(-1).title, /● Custom file… \(C:\\sounds\\done\.wav\)/)
})

await rm(dir, { recursive: true, force: true })
console.log(`\n${passed} passed (${runtime})`)
