// Self-contained tests. Run with `bun test.mjs` or `node test.mjs` (Node 22+). Nothing is spawned (dry run).
import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises"
import { existsSync } from "node:fs"
import { EventEmitter } from "node:events"
import { spawnSync } from "node:child_process"
import plugin, { createWatcher, resetPluginToggleCache } from "./server.js"
import tui, { mainOptions, soundOptions, createNotifyDialog } from "./tui.js"
import { plan, windowsScript, loadSettings, saveSettings, resetSettingsCache, soundFile, defaults, send, formatDuration, runCommand, parseReport, cleanStderr, selfTest, onNotifyFailure, recent, powershellArgs, DEFAULT_APP_ID } from "./shared.js"

/** Fake child_process.spawn: records calls, then plays back a scripted process result. */
function fakeSpawn(behaviours) {
  const calls = []
  const fn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts })
    const b = typeof behaviours === "function" ? behaviours(cmd, calls.length) : behaviours[Math.min(calls.length - 1, behaviours.length - 1)]
    if (b.throw) throw b.throw
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.killed = false
    child.kill = () => {
      child.killed = true
    }
    setTimeout(() => {
      if (b.error) return child.emit("error", Object.assign(new Error(b.error.message), { code: b.error.code }))
      if (b.hang) return
      if (b.stdout) child.stdout.emit("data", Buffer.from(b.stdout))
      if (b.stderr) child.stderr.emit("data", Buffer.from(b.stderr))
      child.emit("close", b.code ?? 0, null)
    }, 1)
    return child
  }
  fn.calls = calls
  return fn
}
const OK_REPORT = "NOTIFY host=PowerShell 5.1.26100.1, FullLanguage, Microsoft Windows NT 10.0.26100.0\r\nNOTIFY toast=ok (WinRT toast, app id x, setting Enabled)\r\nNOTIFY sound=ok (SoundPlayer, C:\\Windows\\Media\\chimes.wav)\r\nNOTIFY done=failed 0\r\n"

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

await test("Windows: one powershell.exe -EncodedCommand (absolute path, not hidden-window, reports every step), no injection", () => {
  const evil = `'; Remove-Item C:\\ -Recurse; $(calc) "\`n`
  const p = plan({ title: evil, message: "<toast>&amp; done", settings: { mode: "toast+sound", volume: 50, sound: "chimes", enabled: true }, platform: "win32", env: { WINDIR: "C:\\Windows" } })
  assert.equal(p.commands.length, 1)
  const { cmd, args } = p.commands[0]
  assert.equal(cmd, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")
  assert.equal(p.commands[0].fallbackCmd, "powershell.exe")
  assert.equal(p.commands[0].expectReport, true)
  assert.deepEqual(args.slice(0, 7), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-OutputFormat", "Text", "-EncodedCommand"])
  assert.equal(args.length, 8)
  assert.ok(!args.includes("-WindowStyle"), "-WindowStyle Hidden could hide the terminal OpenCode runs in")
  const script = Buffer.from(args[7], "base64").toString("utf16le")
  assert.equal(Buffer.from(script, "utf16le").toString("base64"), args[7], "EncodedCommand = base64 of UTF-16LE")
  assert.match(script, /^\$ErrorActionPreference = 'Stop'/)
  assert.ok(!/ErrorActionPreference = 'SilentlyContinue'/.test(script), "errors must not be swallowed")
  assert.ok(!/\bfunction [DR]\(/.test(script) && !/^\s*R '/m.test(script), "`r` is a built-in alias (Invoke-History): helper functions need unambiguous names")
  for (const step of ["host", "toast", "sound", "done"]) assert.match(script, new RegExp(`Write-NotifyStep '${step}'`))
  assert.match(script, /exit \$failed/)
  assert.match(script, /\$notifier\.Setting/)
  assert.match(script, /SoundPlayer[\s\S]*PlaySync/)
  assert.ok(!script.includes("Remove-Item"), "title must only appear base64-encoded")
  assert.ok(!script.includes("<toast>&amp;"))
  assert.match(script, /ToastNotificationManager/)
  assert.match(script, /NotifyIcon/)
  assert.match(script, /MediaPlayer/)
  assert.match(script, /\$vol = 0\.50/)
  const b64s = [...script.matchAll(/Get-NotifyText '([A-Za-z0-9+/=]*)'/g)].map((m) => Buffer.from(m[1], "base64").toString("utf8"))
  assert.equal(b64s[0], evil.replace(/\s+/g, " ").trim())
  assert.equal(b64s[2], "C:\\Windows\\Media\\chimes.wav")
  assert.equal(b64s[3], DEFAULT_APP_ID)
  assert.equal(DEFAULT_APP_ID, "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe")
  const custom = Buffer.from(plan({ title: "t", message: "m", settings: { mode: "toast", volume: 50, sound: "chimes", appId: "My.App" }, platform: "win32", env: {} }).commands[0].args[7], "base64").toString("utf16le")
  assert.ok(custom.includes(`Get-NotifyText '${Buffer.from("My.App").toString("base64")}'`))
  assert.equal(plan({ title: "t", message: "m", settings: { mode: "sound", volume: 0, sound: "chimes" }, platform: "win32", env: {} }).commands.length, 0)
  assert.equal(powershellArgs("x").at(-1), Buffer.from("x", "utf16le").toString("base64"))
  const silent = Buffer.from(plan({ title: "t", message: "m", settings: { mode: "toast", volume: 50, sound: "chimes" }, platform: "win32", env: {} }).commands[0].args.at(-1), "base64").toString("utf16le")
  assert.match(silent, /\$wantSound = \$false/)
  assert.match(windowsScript({ title: "a", message: "b", volume: 0, toast: false, sound: true }), /\$wantToast = \$false/)
})

await test("runCommand: spawn options, success report, the silent 'exit 0 without output' case, ENOENT fallback, timeout, failed step", async () => {
  const c = plan({ title: "T", message: "M", settings: { mode: "toast+sound", volume: 100, sound: "chimes" }, platform: "win32", env: {} }).commands[0]
  let sp = fakeSpawn([{ stdout: OK_REPORT, code: 0 }])
  let r = await runCommand(c, { spawnImpl: sp })
  assert.equal(r.ok, true)
  assert.equal(r.report.toast, "ok (WinRT toast, app id x, setting Enabled)")
  assert.deepEqual(sp.calls[0].opts, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, shell: false, detached: false })
  // what the old detached spawn produced: powershell exits 0 at once and runs nothing
  r = await runCommand(c, { spawnImpl: fakeSpawn([{ code: 0 }]) })
  assert.equal(r.ok, false)
  assert.match(r.error, /powershell\.exe exited with code 0 without running the notification script/)
  sp = fakeSpawn([{ error: { code: "ENOENT", message: "spawn ENOENT" } }, { stdout: OK_REPORT }])
  r = await runCommand(c, { spawnImpl: sp })
  assert.equal(r.ok, true)
  assert.deepEqual(sp.calls.map((x) => x.cmd), [c.cmd, "powershell.exe"])
  r = await runCommand(c, { spawnImpl: fakeSpawn([{ error: { code: "ENOENT", message: "spawn powershell.exe ENOENT" } }]) })
  assert.match(r.error, /could not run: ENOENT/)
  r = await runCommand(c, { spawnImpl: fakeSpawn([{ throw: Object.assign(new Error("EACCES nope"), { code: "EACCES" }) }]) })
  assert.match(r.error, /could not run: EACCES/)
  sp = fakeSpawn([{ hang: true }])
  r = await runCommand(c, { spawnImpl: sp, timeoutMs: 30 })
  assert.match(r.error, /timed out/)
  r = await runCommand(c, { spawnImpl: fakeSpawn([{ code: 1, stdout: "NOTIFY toast=FAILED: WinRT toast failed: x; balloon fallback: y\r\nNOTIFY sound=ok (SoundPlayer, a.wav)\r\nNOTIFY done=failed 1\r\n" }]) })
  assert.equal(r.ok, false)
  assert.equal(r.error, "toast: FAILED: WinRT toast failed: x; balloon fallback: y")
  r = await runCommand(c, { spawnImpl: fakeSpawn([{ code: 90, stderr: "NOTIFY fatal=boom" }]) })
  assert.match(r.error, /code 90 without running the notification script: NOTIFY fatal=boom/)
  assert.deepEqual(parseReport("junk\nNOTIFY a=1 \r\nNOTIFY b=x=y"), { a: "1", b: "x=y" })
  assert.equal(cleanStderr('#< CLIXML\r\n<Objs><S S="Error">Access denied_x000D__x000A_</S></Objs>'), "Access denied")
})

await test("send() + selfTest(): failures are never silent (error log, history, listener, report text)", async () => {
  const errLog = path.join(dir, "notify-errors.log")
  const live = { ...env, OPENCODE_NOTIFY_DRY_RUN: "", OPENCODE_NOTIFY_ERROR_LOG: errLog }
  const seen = []
  const off = onNotifyFailure((r) => seen.push(r.error))
  try {
    const r = send({ kind: "done", title: "T", message: "M", settings: { ...defaults({}, "win32"), enabled: true }, env: live, platform: "win32", spawnImpl: fakeSpawn([{ code: 0 }]) })
    assert.equal(JSON.stringify(r).includes("outcome"), false, "outcome is not serialised")
    const o = await r.outcome
    assert.equal(o.ok, false)
    assert.equal(r.ok, false)
    assert.match(recent().at(-1).error, /without running the notification script/)
    assert.equal(seen.length, 1)
    assert.match(await readFile(errLog, "utf8"), /without running the notification script/)
    const good = send({ kind: "done", title: "T", message: "M", settings: { ...defaults({}, "win32"), enabled: true }, env: live, platform: "win32", spawnImpl: fakeSpawn([{ stdout: OK_REPORT }]) })
    assert.equal((await good.outcome).ok, true)
    assert.equal(seen.length, 1)
    // self-test forces toast + sound even in "sound only" mode with volume 0
    resetSettingsCache()
    saveSettings((x) => Object.assign(x, { mode: "sound", volume: 0, sound: "chimes", enabled: false }), live, "win32")
    const sp = fakeSpawn([{ code: 1, stdout: "NOTIFY host=PowerShell 5.1\r\nNOTIFY toast=FAILED: Windows blocks toasts for app id 'x': DisabledForUser; balloon fallback: z\r\nNOTIFY sound=ok (SoundPlayer, c.wav)\r\nNOTIFY done=failed 1", stderr: "" }])
    const t = await selfTest({ env: live, platform: "win32", spawnImpl: sp })
    assert.equal(t.ok, false)
    const script = Buffer.from(sp.calls[0].args.at(-1), "base64").toString("utf16le")
    assert.match(script, /\$wantToast = \$true/)
    assert.match(script, /\$wantSound = \$true/)
    assert.match(script, /\$vol = 1\.00/)
    assert.match(t.text, /RESULT: FAILED: toast: FAILED: Windows blocks toasts .*DisabledForUser/)
    assert.match(t.text, /your mode setting is "sound"/)
    assert.match(t.text, /switched OFF/)
    assert.match(t.text, /host: PowerShell 5\.1/)
    assert.match(t.text, /notify-errors\.log/)
    const ok = await selfTest({ env: live, platform: "win32", spawnImpl: fakeSpawn([{ stdout: OK_REPORT }]) })
    assert.equal(ok.ok, true)
    assert.match(ok.text, /RESULT: OK[\s\S]*toast: ok \(WinRT/)
  } finally {
    off()
    resetSettingsCache()
    await rm(env.OPENCODE_NOTIFY_SETTINGS, { force: true })
  }
})

const pwsh = [process.env.PWSH, "/tmp/pwsh/pwsh", ...String(process.env.PATH || "").split(path.delimiter).map((d) => path.join(d, "pwsh"))].find((p) => p && existsSync(p))
await test(`generated script runs in a real PowerShell${pwsh ? "" : " (SKIPPED: no pwsh found)"}`, async () => {
  if (!pwsh) return
  const evil = `x'; Write-Output PWNED; $(Write-Output PWNED2) "\`ž`
  const c = plan({ title: evil, message: "Hotovo – žluťoučký", settings: { mode: "toast+sound", volume: 50, sound: "/nonexistent.wav" }, platform: "win32", env: {} }).commands[0]
  const r = await runCommand({ ...c, cmd: pwsh, fallbackCmd: undefined }, { timeoutMs: 60000 })
  // on Linux WinRT / WinForms / sound are missing: every step must still report, and the failure count is the exit code
  assert.ok("host" in r.report && "toast" in r.report && "sound" in r.report && "done" in r.report, JSON.stringify(r))
  assert.equal(r.code, 2)
  assert.match(r.report.toast, /^FAILED: WinRT toast failed/)
  assert.match(r.report.sound, /^FAILED: sound file not found: \/nonexistent\.wav/)
  assert.ok(!JSON.stringify(r).includes("PWNED"))
  // the base64 decoder returns the exact text (diacritics, quotes, $() untouched)
  const script = Buffer.from(c.args.at(-1), "base64").toString("utf16le").split("\r\n")
  const probe = [script.find((l) => l.startsWith("function Get-NotifyText")), script.find((l) => l.startsWith("$title =")), "[Console]::OutputEncoding = [Text.Encoding]::UTF8", "[Console]::Out.Write($title)"].join("\r\n")
  const out = spawnSync(pwsh, powershellArgs(probe), { encoding: "utf8" })
  assert.equal(out.stdout, evil)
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
    assert.match((await tools.find((t) => t.name === "notify_test").execute({})).content, /Self-test \(\w+\): toast \+ sound[\s\S]*dry run/)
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
  const alerts = []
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
        alert: async (a) => void alerts.push(a),
        clear: () => {},
      },
    },
  }
  tui.setup(ctx)
  const cmd = layer.commands[0]
  assert.equal(cmd.slash.name, "notify")
  assert.equal(cmd.palette, true)
  assert.equal(layer.commands[1].slash.name, "notify-test")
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
  // live (non dry-run) test button and /notify-test with a failing PowerShell: the diagnostics dialog opens
  const live = { ...env, OPENCODE_NOTIFY_DRY_RUN: "", OPENCODE_NOTIFY_ERROR_LOG: path.join(dir, "tui-errors.log") }
  const failing = createNotifyDialog(ctx, { platform: "win32", env: live, spawnImpl: fakeSpawn([{ code: 0 }]) })
  await failing.test()
  assert.equal(alerts.at(-1).title, "Notification test FAILED")
  assert.match(alerts.at(-1).message, /without running the notification script/)
  await failing.diagnose()
  assert.equal(alerts.at(-1).title, "Notification self-test FAILED")
  const working = createNotifyDialog(ctx, { platform: "win32", env: live, spawnImpl: fakeSpawn([{ stdout: OK_REPORT }]) })
  await working.test()
  assert.equal(toasts.at(-1).message, "Test notification OK")
  await working.diagnose()
  assert.equal(alerts.at(-1).title, "Notification self-test OK")
})

await rm(dir, { recursive: true, force: true })
console.log(`\n${passed} passed (${runtime})`)
