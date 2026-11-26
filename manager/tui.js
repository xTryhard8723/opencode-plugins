// opencode-plugin-manager (TUI side): one dialog to switch every plugin on and off, live.
//
//   /pm   (aliases /plugin-manager, /toggles)   or   ctrl+p -> "Plugin manager"
//
// The list is built dynamically every time it opens: every *.js/*.ts file and folder in
// ~/.config/opencode/plugins, <project>/.opencode/plugins (and plugin/), every live server plugin
// OpenCode reports, plus features such as the skill router. Drop a new plugin into the folder and it is in
// the list next time; nothing to register. enter (or ctrl+t) toggles the selected plugin, ctrl+r refreshes:
//   soft  plugins with the soft-toggle contract (all plugins in this repo): instant, no reload
//   hard  any other plugin: "-<id>" in opencode.json(c) "plugins"; OpenCode's supervisor unloads it live
//
// Why not the built-in /settings dialog? Verified in @opencode/cli 2.4.2: /settings is a fixed list of
// cli.json options with no plugin extension point, and the built-in /plugins dialog can only enable or
// disable TUI plugins (server plugins show status, errors and updates only). The TUI plugin API does offer
// keymap commands (slash + palette), dialogs and toasts, which is what this uses.
//
// TUI contract used (from @opencode/plugin/tui 2.4.2 types): export default { id, setup(ctx) };
// ctx.keymap.layer(() => ({ commands: [{ id, title, group, palette, slash: { name, aliases }, run }] }));
// ctx.ui.dialog.select({ title, options, current, actions }); ctx.ui.dialog.clear(); ctx.ui.toast.show(...);
// ctx.client.plugin.list({ location }); ctx.data.location.default().

import { discover, setEnabled } from "./shared.js"

const unwrap = (r) => (Array.isArray(r) ? r : Array.isArray(r?.data) ? r.data : [])

export function optionsFor(list) {
  return list.map((p) => ({
    title: `${p.enabled ? "●" : "○"} ${p.id}`,
    value: p.id,
    description: p.title || p.file || "",
    footer: p.locked ? "always on" : `${p.enabled ? "on" : "off"} · ${p.mode}${p.status && !["active", "unknown", "disabled"].includes(p.status) ? ` · ${p.status}` : ""}`,
    category: p.scope === "feature" ? "Features" : p.scope === "project" ? "Project plugins" : p.scope === "global" ? "Plugins" : "Other plugins",
  }))
}

export function createManager(ctx) {
  const location = () => {
    try {
      return ctx.location ?? ctx.data?.location?.default?.()
    } catch {
      return undefined
    }
  }
  const projectDir = () => location()?.directory
  const live = async () => {
    try {
      return unwrap(await ctx.client.plugin.list({ location: location() }))
    } catch {
      return []
    }
  }

  async function toggle(id) {
    const current = discover({ projectDir: projectDir(), live: await live() }).find((p) => p.id === id)
    if (!current) return
    const r = setEnabled(id, !current.enabled, { projectDir: projectDir(), live: await live() })
    ctx.ui.toast.show({ variant: r.ok ? "success" : "error", title: "Plugin manager", message: r.message, duration: 4000 })
    return r
  }

  async function open(currentId) {
    const list = discover({ projectDir: projectDir(), live: await live() })
    if (!list.length) {
      await ctx.ui.dialog.alert({ title: "Plugin manager", message: "No plugins found in ~/.config/opencode/plugins or .opencode/plugins." })
      return
    }
    let action
    const later = (next) => {
      action = next
      ctx.ui.dialog.clear()
    }
    const picked = await ctx.ui.dialog.select({
      title: "Plugin manager — enter toggles",
      placeholder: "Search plugins",
      options: optionsFor(list),
      current: currentId ?? list[0].id,
      actions: [
        { bind: "ctrl+t", title: "toggle", side: "right", onTrigger: (id) => later({ type: "toggle", id }) },
        { bind: "ctrl+r", title: "refresh", selection: "none", onTrigger: () => later({ type: "refresh", id: currentId }) },
      ],
    })
    if (picked !== undefined) action = { type: "toggle", id: picked }
    if (!action) return // escape
    if (action.type === "toggle") await toggle(action.id).catch((e) => ctx.ui.toast.show({ variant: "error", message: String(e?.message ?? e) }))
    return open(action.id ?? currentId)
  }

  return { open, toggle }
}

export default {
  id: "plugin-manager-tui",
  setup(ctx) {
    const manager = createManager(ctx)
    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "plugin-manager.open",
          title: "Plugin manager",
          description: "Switch plugins on and off (live)",
          group: "System",
          palette: true,
          slash: { name: "pm", aliases: ["plugin-manager", "toggles"] },
          run() {
            manager.open().catch((e) => ctx.ui.toast.show({ variant: "error", title: "Plugin manager", message: String(e?.message ?? e) }))
          },
        },
      ],
    }))
  },
}
