// opencode-plugin-manager (server side) for OpenCode 2.x.
//
// Install the whole folder: ~/.config/opencode/plugins/manager/  (server.js + tui.js + shared.js)
// OpenCode loads server.js as a server plugin and, because the folder also has tui.js, loads tui.js in the
// terminal UI (verified in @opencode/cli 2.4.2: a plugin folder resolves "server" and "tui" entrypoints).
//
// What this side does:
//   - tools plugins_list / plugins_toggle, so you can also say "vypni memory" / "turn pulse back on" in chat
//     (the agent may not switch off guard, injection-guard or the manager itself; do that in /pm)
//   - skill router (automatic, toggleable as "skill-router"): for each prompt it matches your installed
//     skills against what you asked and adds a one-line <skill-hint> naming the skill to load. Nothing is
//     added when no skill clearly fits.
//
// OpenCode 2 contract used here (verified against @opencode/cli 2.4.2):
//   export default { id, setup(ctx) }; ctx.tool.transform(...); ctx.session.hook("prompt" | "context", ...)
//   ctx.plugin.list({ location })  -> live plugin states;  ctx.skill.list({ location }) -> installed skills
//
// Config: OPENCODE_PLUGIN_MANAGER_PROTECT  comma list the agent may not disable (default "guard,injection-guard")

import { statSync, readFileSync } from "node:fs"
import { MANAGER_ID, discover, formatList, setEnabled, statePath } from "./shared.js"

const PLUGIN_ID = "plugin-manager"
// opencode-plugin-manager:soft-toggle (the skill-router feature is switched with this id)
const ROUTER_ID = "skill-router"
const cache = { stamp: "", disabled: new Set() }
export function featureEnabled(id) {
  let stamp = "missing"
  try {
    const st = statSync(statePath())
    stamp = `${st.mtimeMs}:${st.size}`
  } catch {}
  if (stamp !== cache.stamp) {
    cache.stamp = stamp
    let list = []
    try {
      list = JSON.parse(readFileSync(statePath(), "utf8")).disabled
    } catch {}
    cache.disabled = new Set(Array.isArray(list) ? list : [])
  }
  return !cache.disabled.has(id)
}

// ---------------------------------------------------------------------------
// skill router
// ---------------------------------------------------------------------------

const STOP = new Set(
  ("the and for with that this from into have has was were are you your our can could would should will please just also then than what when where which how why who not but all any some its let make use using " +
    "need want help code file files thing things work into about after before does done get like want skill skills " +
    "je jsem jsi jsme jste jsou byl byla bylo by bych aby ale ani nebo pro pri při ktery který ktera která které co jak kde kdy proc proč tak take také jen uz už ted teď prosim prosím chci muzes můžeš udelej udělej").split(/\s+/),
)
const fold = (t) => String(t).toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "")
const stem = (w) => (w.length > 7 ? w.slice(0, Math.max(5, w.length - 3)) : w)

// Czech (and casual English) intent words -> the vocabulary skill descriptions use.
const INTENTS = [
  [/^(?:chyb|bug|nefung|nejde|pada|spadn|vyjimk|exception|crash|zamrz|hang|zasekn)/, ["bug", "debug", "exception"]],
  [/^(?:pomal|zrychl|vykon|slow|lag|seka|optimaliz)/, ["performance", "slow", "profile"]],
  [/^(?:refaktor|prepis|uklid|cleanup|restruktur)/, ["refactor"]],
  [/^(?:review|zkontroluj|kontrol|prohledn)/, ["review"]],
  [/^(?:bezpecn|zranitel|utok|secur|vuln)/, ["security", "audit"]],
  [/^(?:dotaz|databaz|index|query|deadlock)/, ["sql", "query"]],
  [/^(?:histori|commit|bisect|reflog|rebase|ztracen)/, ["git", "history", "commit"]],
  [/^(?:pipelin|gitlab)/, ["pipeline", "gitlab"]],
  [/^(?:kontejner|docker|server|nginx|traefik)/, ["docker", "server"]],
  [/^(?:architekt|zmapuj|neznam|onboard)/, ["architecture", "codebase", "map"]],
  [/^(?:ticket|jira|tiket)/, ["ticket", "jira"]],
  [/^(?:solution|projekt|monorepo|csproj)/, ["solution", "projects"]],
]

export function promptWords(text) {
  const out = new Set()
  const raw = fold(String(text ?? "").replace(/```[\s\S]*?```/g, " ").slice(0, 3000))
  for (const w of raw.split(/[^\p{L}\p{N}]+/u)) {
    if (w.length < 3 || STOP.has(w) || /^\d+$/.test(w)) continue
    out.add(stem(w))
    for (const [re, add] of INTENTS) if (re.test(w)) add.forEach((a) => out.add(a))
  }
  return [...out]
}

/** Ranks skills for a prompt: name parts count double, description words once. Returns [{ skill, score }]. */
export function rankSkills(prompt, skills, { min = 3 } = {}) {
  // min 3 = e.g. a name word (2) + one description word (1): low noise, silent when nothing clearly fits
  const words = promptWords(prompt)
  if (!words.length) return []
  const ranked = []
  for (const s of skills) {
    if (!s?.name || s.autoinvoke === false) continue
    const nameParts = fold(s.name).split(/[^a-z0-9]+/).filter((w) => w.length >= 3).map(stem)
    const desc = new Set(fold(s.description || "").split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3 && !STOP.has(w)).map(stem))
    let score = 0
    for (const w of words) {
      if (nameParts.some((n) => n.startsWith(w) || w.startsWith(n))) score += 2
      else if ([...desc].some((d) => d.startsWith(w) || (w.length >= 5 && w.startsWith(d) && d.length >= 4))) score += 1
    }
    if (score >= min) ranked.push({ skill: s, score })
  }
  return ranked.sort((a, b) => b.score - a.score).slice(0, 2)
}

export function skillHint(ranked) {
  if (!ranked.length) return ""
  const list = ranked.map(({ skill }) => `${skill.name}${skill.description ? ` (${String(skill.description).replace(/\s+/g, " ").slice(0, 110)})` : ""}`)
  return `<skill-hint>Matching skill${ranked.length > 1 ? "s" : ""} for this request: ${list.join("; ")}. Load ${ranked.length > 1 ? "the best fit" : "it"} with the skill tool before you start, unless it is already loaded.</skill-hint>`
}

// ---------------------------------------------------------------------------
// plugin
// ---------------------------------------------------------------------------

const unwrap = (r) => (Array.isArray(r) ? r : Array.isArray(r?.data) ? r.data : [])

export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    const projectDir = ctx?.location?.directory
    const protect = new Set(String(process.env.OPENCODE_PLUGIN_MANAGER_PROTECT ?? ctx?.options?.protect ?? "guard,injection-guard").split(",").map((s) => s.trim()).filter(Boolean))
    const live = async () => {
      try {
        return unwrap(await ctx.plugin.list({ location: projectDir ? { directory: projectDir } : undefined }))
      } catch {
        return []
      }
    }

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "plugins_list",
        description: "List the user's OpenCode plugins with on/off state, toggle mode (soft = instant, hard = config reload) and load status. Read-only.",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { codemode: false },
        async execute() {
          return { content: formatList(discover({ projectDir, live: await live() })) + "\n\nThe user can toggle these in the TUI with /pm (or ctrl+p → Plugin manager)." }
        },
      })
      editor.add({
        name: "plugins_toggle",
        description: "Turn one of the user's OpenCode plugins (or the skill-router feature) on or off, live, without a restart. Only when the user asks for it. guard, injection-guard and the plugin manager cannot be disabled from here.",
        input: {
          type: "object",
          properties: { id: { type: "string", description: "Plugin id from plugins_list, e.g. \"simple-memory\", \"pulse\", \"repo-index\"." }, enabled: { type: "boolean", description: "true = on, false = off." } },
          required: ["id", "enabled"],
          additionalProperties: false,
        },
        options: { codemode: false },
        async execute(input) {
          const id = String(input?.id || "")
          if (input?.enabled === false && protect.has(id)) return { content: `${id} is protected: the agent may not switch it off. The user can do it in /pm.` }
          const r = setEnabled(id, input?.enabled !== false, { projectDir, live: await live() })
          return { content: r.message }
        },
      })
    })

    // ---- skill router (automatic) -------------------------------------------
    const prompts = new Map()
    const hints = new Map()
    let skills = { at: 0, list: [] }
    const loadSkills = async () => {
      if (Date.now() - skills.at < 60_000) return skills.list
      try {
        skills = { at: Date.now(), list: unwrap(await ctx.skill.list({ location: projectDir ? { directory: projectDir } : undefined })) }
      } catch {
        skills = { at: Date.now(), list: [] }
      }
      return skills.list
    }

    await ctx.session.hook("prompt", async (event) => {
      if (!featureEnabled(ROUTER_ID)) return
      if (event?.sessionID && typeof event?.prompt?.text === "string") {
        prompts.set(event.sessionID, event.prompt.text)
        hints.delete(event.sessionID)
        if (prompts.size > 64) prompts.delete(prompts.keys().next().value)
      }
    })

    await ctx.session.hook("context", async (event) => {
      if (!featureEnabled(ROUTER_ID) || !Array.isArray(event?.system)) return
      try {
        const prompt = prompts.get(event.sessionID)
        if (!prompt) return
        let h = hints.get(event.sessionID)
        if (h === undefined) {
          h = skillHint(rankSkills(prompt, await loadSkills()))
          hints.set(event.sessionID, h)
        }
        if (h) event.system.push({ type: "text", text: h })
      } catch {}
    })
  },
}
