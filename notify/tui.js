// opencode-notify (TUI side): the /notify settings dialog.
//
//   /notify   (aliases /notifications, /notify-settings)   or   ctrl+p -> "Notification settings"
//
// Rows: on/off, mode (toast + sound | notification only | sound only), volume, sound picker (built-in sounds of your
// OS or a custom .wav/.aiff/.oga path), minimum turn length, error / waiting-for-you notifications, and a
// "Send test notification" row (also ctrl+t anywhere in the dialog) that plays exactly what you picked.
// Everything is saved to <config>/notify-settings.json; the server side reads it on the next event, no restart.
//
// TUI contract used (from @opencode/plugin/tui 2.4.2 types): ctx.keymap.layer({ commands: [{ slash, palette, run }] }),
// ctx.ui.dialog.select({ title, options, current, actions }), ctx.ui.dialog.prompt(...), ctx.ui.dialog.clear(),
// ctx.ui.toast.show(...).

import { MODES, VOLUMES, MIN_SECONDS, loadSettings, saveSettings, soundList, soundTitle, send, settingsPath } from "./shared.js"

const onOff = (b) => (b ? "On" : "Off")
const vol = (v) => (v === 0 ? "Mute (0%)" : `${v}%`)
const secs = (s) => (s === 0 ? "0s (always)" : `${s}s`)

/** Main dialog rows for the given settings (exported for tests). */
export function mainOptions(s, platform = process.platform) {
  return [
    { value: "enabled", title: `Enabled: ${onOff(s.enabled)}`, category: "General" },
    { value: "mode", title: `Mode: ${MODES.find((m) => m.id === s.mode)?.title ?? s.mode}`, category: "General" },
    { value: "volume", title: `Volume: ${vol(s.volume)}`, category: "Sound" },
    { value: "sound", title: `Sound: ${soundTitle(s.sound, platform)}`, category: "Sound" },
    { value: "minSeconds", title: `Notify after turns longer than: ${secs(s.minSeconds)}`, category: "When" },
    { value: "onError", title: `On errors: ${onOff(s.onError)}`, category: "When" },
    { value: "onInput", title: `When OpenCode waits for you: ${onOff(s.onInput)}`, category: "When" },
    { value: "test", title: "▶ Send test notification", category: "Test" },
  ]
}

export function soundOptions(s, platform = process.platform) {
  const list = soundList(platform).map((x) => ({ value: x.id, title: `${s.sound === x.id ? "● " : "○ "}${x.title}`, description: x.file, category: "Built-in sounds" }))
  const custom = !soundList(platform).some((x) => x.id === s.sound)
  list.push({ value: "__custom__", title: `${custom ? "● " : "○ "}Custom file…${custom ? ` (${s.sound})` : ""}`, description: "Path to a .wav (Windows), .aiff (macOS) or .oga/.wav (Linux) file", category: "Custom" })
  return list
}

export function createNotifyDialog(ctx, { platform = process.platform, env = process.env } = {}) {
  const toast = (message, variant = "info") => ctx.ui.toast.show({ variant, title: "Notifications", message, duration: 3500 })
  const test = () => {
    const s = loadSettings(env, platform)
    const r = send({ kind: "test", title: "OpenCode notification test", message: `Mode ${s.mode}, volume ${s.volume}%, sound ${soundTitle(s.sound, platform)}`, settings: s, env, platform, force: true })
    toast(r.dryRun ? "Test planned (dry run, nothing played)" : `Test sent via ${r.commands.join(" + ") || (r.bell ? "terminal bell" : "nothing")}`, "success")
    return r
  }

  async function pick(title, options, current, actions) {
    return ctx.ui.dialog.select({ title, options, current, actions })
  }

  async function edit(field) {
    const s = loadSettings(env, platform)
    if (field === "enabled" || field === "onError" || field === "onInput") {
      saveSettings((x) => (x[field] = !x[field]), env, platform)
      return
    }
    if (field === "test") return void test()
    if (field === "mode") {
      const v = await pick("Notification mode", MODES.map((m) => ({ value: m.id, title: `${s.mode === m.id ? "● " : "○ "}${m.title}`, description: m.description })), s.mode)
      if (v !== undefined) saveSettings((x) => (x.mode = v), env, platform)
      return
    }
    if (field === "volume") {
      const v = await pick("Volume", VOLUMES.map((n) => ({ value: n, title: `${s.volume === n ? "● " : "○ "}${vol(n)}` })), VOLUMES.includes(s.volume) ? s.volume : 75)
      if (v !== undefined) saveSettings((x) => (x.volume = v), env, platform)
      return
    }
    if (field === "minSeconds") {
      const v = await pick("Notify after turns longer than", MIN_SECONDS.map((n) => ({ value: n, title: `${s.minSeconds === n ? "● " : "○ "}${secs(n)}` })), MIN_SECONDS.includes(s.minSeconds) ? s.minSeconds : 5)
      if (v !== undefined) saveSettings((x) => (x.minSeconds = v), env, platform)
      return
    }
    if (field === "sound") {
      const v = await pick("Sound — enter selects, ctrl+t previews", soundOptions(s, platform), soundList(platform).some((x) => x.id === s.sound) ? s.sound : "__custom__", [
        {
          bind: "ctrl+t",
          title: "preview",
          side: "right",
          onTrigger: (id) => {
            if (id === "__custom__") return
            send({ kind: "test", title: "Sound preview", message: soundTitle(id, platform), settings: { ...loadSettings(env, platform), sound: id, mode: "sound", enabled: true }, env, platform, force: true })
          },
        },
      ])
      if (v === "__custom__") {
        const p = await ctx.ui.dialog.prompt({ title: "Custom sound file", description: "Full path to a sound file", placeholder: platform === "win32" ? "C:\\Users\\me\\Music\\done.wav" : "/path/to/sound.wav", value: soundList(platform).some((x) => x.id === s.sound) ? "" : s.sound })
        if (p && p.trim()) saveSettings((x) => (x.sound = p.trim()), env, platform)
      } else if (v !== undefined) saveSettings((x) => (x.sound = v), env, platform)
    }
  }

  async function open(current) {
    const s = loadSettings(env, platform)
    let action
    const later = (next) => {
      action = next
      ctx.ui.dialog.clear()
    }
    const picked = await ctx.ui.dialog.select({
      title: "Notifications — enter changes",
      placeholder: "Search settings",
      options: mainOptions(s, platform),
      current: current ?? "enabled",
      actions: [{ bind: "ctrl+t", title: "test", selection: "none", side: "right", onTrigger: () => later({ type: "test" }) }],
    })
    if (picked !== undefined) action = { type: "edit", field: picked }
    if (!action) return // escape closes
    try {
      if (action.type === "test") test()
      else await edit(action.field)
    } catch (e) {
      toast(String(e?.message ?? e), "error")
    }
    return open(action.field ?? current)
  }

  return { open, edit, test, settingsFile: () => settingsPath(env) }
}

export default {
  id: "notify-tui",
  setup(ctx) {
    const dialog = createNotifyDialog(ctx)
    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "notify.settings",
          title: "Notification settings",
          description: "Desktop notifications: on/off, mode, volume, sound, test",
          group: "System",
          palette: true,
          slash: { name: "notify", aliases: ["notifications", "notify-settings"] },
          run() {
            dialog.open().catch((e) => ctx.ui.toast.show({ variant: "error", title: "Notifications", message: String(e?.message ?? e) }))
          },
        },
      ],
    }))
  },
}
