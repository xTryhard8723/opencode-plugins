// opencode-guard: a safety and secret shield for OpenCode 2.x, in one drop-in file.
//
// What it does (all local, deterministic, no LLM calls, no npm install, no build, no server):
//   1. Before every tool call (ctx.tool.hook("execute.before")) it checks
//      - destructive shell commands: rm -rf of / ~ $HOME, force-push to main/master, git reset --hard,
//        git clean -fdx, DROP DATABASE/TABLE, chmod -R 777, mkfs, dd of=/dev/..., fork bombs, ...
//      - hardcoded secrets in writes, edits, shell commands and Code Mode code
//        (GitHub/GitLab/OpenAI/Anthropic/AWS/Slack/Discord/Stripe/Google/npm tokens, PEM private keys,
//        DB connection strings with a real embedded password)
//      - sensitive files: .env, .env.local, id_rsa, id_ed25519, *.pem, *.key, .git-credentials, ...
//      - self-protection: the agent cannot silently rewrite its own plugins folder or opencode.json(c)
//      A "block" verdict throws, so OpenCode fails that one call and the model sees why.
//   2. After every tool call (ctx.tool.hook("execute.after")) it redacts secrets from tool output
//      before the result is stored and sent to the model, and attaches warnings for "warn" verdicts.
//   3. Tools for the agent: guard_status, guard_allow_once, guard_scan.
//
// Ideas (not code) taken from community guards: gigi206/opencode-guard (self-protection, refusing
// to write a redaction placeholder back), impacte-tech/opencode-bunker (credential paths) and
// red-orbita/opencode-security-agent (exfiltration patterns). Everything here is written from scratch.
//
// This is a heuristic guardrail, not a sandbox: a determined agent can obfuscate a command or write a
// script and run it later. Use a container or VM for real isolation.
//
// OpenCode 2 contract used here (verified against @opencode/cli 2.4.2):
//   export default { id, setup(ctx) }                                       <- what Plugin.define() returns
//   ctx.tool.transform(editor => editor.add({ name, description, input, execute, options }))
//   ctx.tool.hook("execute.before", e => { e.tool, e.input; throw new Error(...) })  <- fails the call
//   ctx.tool.hook("execute.after",  e => { e.status, e.result.content = ... })        <- rewrites the result
//
// Config (environment variables, read at startup):
//   OPENCODE_GUARD_MODE    block (default) | warn (never block, only warn) | off
//   OPENCODE_GUARD_REDACT  on (default) | off   redact secrets in tool output
//   OPENCODE_GUARD_ALLOW_TOOL on (default) | off   offer the guard_allow_once tool to the agent
//   OPENCODE_GUARD_LOG     optional path of a JSONL audit log
// or plugin options in opencode.json: { "plugins": [{ "package": "./plugins/guard.js", "options": { "mode": "warn" } }] }
//
// Install: copy this one file into ~/.config/opencode/plugins/ (or <project>/.opencode/plugins/)
// and restart OpenCode.

import path from "node:path"
import { readFile, appendFile, stat } from "node:fs/promises"
import { readFileSync } from "node:fs"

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


const PLUGIN_ID = "guard"
export const PLACEHOLDER = "[guard:redacted"
const MAX_SCAN_BYTES = 2_000_000

// ---------------------------------------------------------------------------
// secret detection
// ---------------------------------------------------------------------------

// Every rule: id, label, regex (global), optional `value` (capture group index holding the secret) and
// `check` (extra validation). Placeholders and documented example keys are ignored.
export const SECRET_RULES = [
  { id: "github-pat", label: "GitHub token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,255}\b/g },
  { id: "github-fine-grained", label: "GitHub fine-grained PAT", re: /\bgithub_pat_[A-Za-z0-9_]{50,255}\b/g },
  { id: "gitlab-pat", label: "GitLab token", re: /\bgl(?:pat|dt|rt|ptt|cbt|oas)-[A-Za-z0-9_\-]{20,}\b/g },
  { id: "anthropic-key", label: "Anthropic API key", re: /\bsk-ant-[A-Za-z0-9_\-]{20,}/g },
  { id: "openai-key", label: "OpenAI-style API key", re: /\bsk-(?!ant-)(?:proj-|svcacct-|admin-)?[A-Za-z0-9_\-]{20,}/g, check: (v) => /\d/.test(v) && /[A-Za-z]/.test(v.slice(3)) },
  { id: "aws-access-key", label: "AWS access key id", re: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g },
  { id: "aws-secret-key", label: "AWS secret access key", re: /aws_?secret_?access_?key["'\s]*[:=]\s*["']?([A-Za-z0-9/+=]{40})\b/gi, value: 1 },
  { id: "slack-token", label: "Slack token", re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { id: "slack-webhook", label: "Slack webhook", re: /https:\/\/hooks\.slack\.com\/services\/T[A-Za-z0-9_]+\/B[A-Za-z0-9_]+\/[A-Za-z0-9_]+/g },
  { id: "discord-token", label: "Discord bot token", re: /\b[MNO][A-Za-z\d_\-]{23,27}\.[A-Za-z\d_\-]{6}\.[A-Za-z\d_\-]{27,40}\b/g },
  { id: "discord-webhook", label: "Discord webhook", re: /https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_\-]{30,}/g },
  { id: "stripe-key", label: "Stripe secret key", re: /\b(?:sk|rk)_live_[A-Za-z0-9]{20,}\b/g },
  { id: "google-api-key", label: "Google API key", re: /\bAIza[0-9A-Za-z_\-]{35}\b/g },
  { id: "npm-token", label: "npm token", re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { id: "private-key", label: "PEM private key", re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g },
  {
    id: "db-url-password",
    label: "connection string with password",
    re: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqps?|mssql|sqlserver|clickhouse):\/\/[^\s:@/'"`]+:([^\s@/'"`]+)@[^\s'"`]+/gi,
    value: 1,
    check: realPassword,
  },
  {
    id: "connstring-password",
    label: "connection string with password",
    re: /\b(?:password|pwd)\s*=\s*([^;'"`\s|(){}<>]{6,})(?=[;'"`\s]|$)/gi,
    value: 1,
    check: realPassword,
  },
]

const PLACEHOLDER_RE = /^(?:\$\(.*\)|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|%[A-Za-z_]+%|<[^>]*>|\{\{.*\}\}|\*+|x+|\.+|changeme|change_me|password|passwd|secret|example|your[_-].*|test|dummy|placeholder|redacted|null|none)$/i

export function entropy(s) {
  if (!s) return 0
  const freq = new Map()
  for (const ch of s) freq.set(ch, (freq.get(ch) || 0) + 1)
  let h = 0
  for (const n of freq.values()) {
    const p = n / s.length
    h -= p * Math.log2(p)
  }
  return h
}

function realPassword(v) {
  let s = v
  try {
    s = decodeURIComponent(v)
  } catch {}
  if (PLACEHOLDER_RE.test(s) || s.startsWith(PLACEHOLDER)) return false
  return s.length >= 8 && entropy(s) >= 2.8
}

function isExample(v) {
  return /EXAMPLE|XXXXXXXX|xxxxxxxx|your[_-]?(?:token|key|secret)|<|\$\{|0{16}|1234567890abcdef|abcdefghijklmnop/i.test(v) || v.includes(PLACEHOLDER)
}

/** Mask a secret for display: first 4 characters, length, never the rest. */
export function mask(v) {
  return v.length <= 8 ? "*".repeat(v.length) : `${v.slice(0, 4)}…(${v.length} chars)`
}

/** Finds secrets in text. Returns [{ rule, label, index, value, masked, line }]. */
export function scanSecrets(text) {
  if (typeof text !== "string" || !text) return []
  const out = []
  for (const r of SECRET_RULES) {
    r.re.lastIndex = 0
    let m
    while ((m = r.re.exec(text))) {
      const value = r.value ? m[r.value] : m[0]
      if (value && !isExample(value) && (!r.check || r.check(value))) {
        const index = m.index + (r.value ? m[0].indexOf(value) : 0)
        if (!out.some((f) => index >= f.index && index < f.index + f.value.length))
          out.push({ rule: r.id, label: r.label, index, value, masked: mask(value), line: text.slice(0, index).split("\n").length })
      }
      if (m[0].length === 0) r.re.lastIndex++
    }
  }
  return out.sort((a, b) => a.index - b.index)
}

/** Replaces every detected secret with a placeholder. */
export function redact(text) {
  const found = scanSecrets(text)
  if (!found.length) return { text, count: 0, found }
  let out = ""
  let at = 0
  for (const f of found) {
    out += text.slice(at, f.index) + `${PLACEHOLDER}:${f.rule}]`
    at = f.index + f.value.length
  }
  return { text: out + text.slice(at), count: found.length, found }
}

// ---------------------------------------------------------------------------
// sensitive paths
// ---------------------------------------------------------------------------

const SAFE_ENV = /^\.env\.(?:example|sample|template|dist|defaults|schema|test\.example)$/i
const SENSITIVE_NAMES = [
  { re: /^\.env$/i, why: ".env file" },
  { re: /^\.env\.[\w.-]+$/i, why: ".env.* file" },
  { re: /^id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?$/i, why: "SSH private key" },
  { re: /\.(?:pem|key|p12|pfx|jks|keystore|ppk)$/i, why: "key/certificate store" },
  { re: /^\.git-credentials$|^\.netrc$|^_netrc$|^\.pgpass$/i, why: "credential file" },
  { re: /^credentials$/i, dir: /[\\/]\.aws$/i, why: "AWS credentials" },
  { re: /\.tfstate(?:\.backup)?$/i, why: "Terraform state (contains secrets)" },
]

/** Returns why a path is sensitive, or undefined. */
export function sensitivePath(p) {
  if (typeof p !== "string" || !p) return undefined
  const clean = p.trim().replace(/^["']|["']$/g, "")
  const base = clean.split(/[\\/]/).pop()
  if (!base || SAFE_ENV.test(base) || /\.pub$/i.test(base)) return undefined
  const dir = clean.slice(0, clean.length - base.length).replace(/[\\/]+$/, "")
  for (const s of SENSITIVE_NAMES) if (s.re.test(base) && (!s.dir || s.dir.test(dir))) return s.why
  return undefined
}

/** Files the agent must not silently rewrite: its own plugins and the OpenCode config. */
export function protectedConfigPath(p) {
  if (typeof p !== "string") return undefined
  const n = p.replace(/\\/g, "/")
  if (/(?:^|\/)opencode\.jsonc?$/i.test(n)) return "OpenCode config"
  if (/(?:^|\/)(?:plugins-state\.json|cli\.json)$/i.test(n)) return "OpenCode plugin manager state"
  if (/(?:^|\/)opencode\/injection-guard\//i.test(n)) return "injection-guard state"
  if (/(?:^|\/)\.?opencode\/plugins?\//i.test(n) || /\/\.config\/opencode\/plugins?\//i.test(n)) return "OpenCode plugins folder"
  return undefined
}

// ---------------------------------------------------------------------------
// destructive commands
// ---------------------------------------------------------------------------

const DANGEROUS_RM_TARGETS = /^(?:\/|\/\*|~|~\/|~\/\*|\$HOME|\$HOME\/|\$HOME\/\*|\$\{HOME\}\/?|\*|\.\.?\/?|\/(?:bin|boot|dev|etc|home|lib|lib64|opt|root|sbin|srv|usr|var|Users|System)\/?\*?|[A-Za-z]:\\?\*?|--no-preserve-root)$/
const READERS = new Set(["cat", "less", "more", "head", "tail", "bat", "batcat", "nl", "strings", "xxd", "od", "hexdump", "base64", "type", "get-content", "gc", "grep", "rg", "awk", "sed", "source", ".", "curl", "wget", "scp", "rsync", "nc", "ncat", "openssl", "gpg", "cp", "mv", "tee", "vi", "vim", "nano", "code", "printenv"])

/** Splits a shell command into simple-command segments (also descends into `sh -c "..."` strings). */
export function segments(command) {
  const out = []
  const visit = (cmd, depth) => {
    for (const part of cmd.split(/\s*(?:&&|\|\||;|\||\n|&(?!>))\s*/)) if (part.trim()) out.push(part.trim())
    if (depth < 2) for (const m of cmd.matchAll(/(?:-c|-Command|eval|exec)\s+(["'])([\s\S]*?)\1/gi)) visit(m[2], depth + 1)
  }
  visit(String(command || ""), 0)
  return out
}

function words(segment) {
  const w = segment.match(/"[^"]*"|'[^']*'|\S+/g) || []
  let i = 0
  while (i < w.length && (/^(?:sudo|doas|command|builtin|nohup|time|nice|env|exec|xargs)$/.test(w[i]) || /^-\w$/.test(w[i]) || /^[A-Za-z_]\w*=/.test(w[i]))) i++
  const rest = w.slice(i).map((x) => x.replace(/^["']|["']$/g, ""))
  if (rest[0]) rest[0] = rest[0].replace(/^\\/, "").split("/").pop().toLowerCase()
  return rest
}

function currentBranch(cwd) {
  try {
    const head = readFileSync(path.join(cwd || process.cwd(), ".git", "HEAD"), "utf8")
    return head.match(/ref: refs\/heads\/(.+)/)?.[1]?.trim()
  } catch {
    return undefined
  }
}

// Each rule: id, severity (block | warn), test(segmentWords, segment, whole) -> message | undefined
export const COMMAND_RULES = [
  {
    id: "rm-root",
    severity: "block",
    test: (w) => {
      if (w[0] !== "rm") return
      const flags = w.filter((x) => x.startsWith("-"))
      const recursive = flags.some((f) => /^-[a-zA-Z]*[rR]/.test(f) || f === "--recursive")
      if (!recursive) return
      const bad = w.slice(1).filter((x) => !x.startsWith("-") || x === "--no-preserve-root").find((t) => DANGEROUS_RM_TARGETS.test(t))
      if (bad) return `recursive rm of "${bad}" would wipe the system, the home folder or the whole working directory`
    },
  },
  {
    id: "rm-root-windows",
    severity: "block",
    test: (w, seg) => {
      if (/^(?:remove-item|ri|rm|del|rd|rmdir)$/i.test(w[0] || "") && /-recurse|\/s\b/i.test(seg) && /(?:^|\s)(?:[A-Za-z]:\\?\*?|~|\$HOME|\$env:USERPROFILE|\$env:SystemRoot)(?:\s|$)/i.test(seg))
        return "recursive delete of a drive root or the user profile"
    },
  },
  {
    id: "git-force-push-main",
    severity: "block",
    test: (w, seg, whole, cwd) => {
      if (w[0] !== "git" || !w.includes("push")) return
      const force = w.some((x) => /^(?:-f|--force|--force-with-lease(?:=.*)?|--force-if-includes|--mirror)$/.test(x) || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(x)) || w.some((x) => /^\+/.test(x))
      if (!force) return
      const refs = w.slice(w.indexOf("push") + 1).filter((x) => !x.startsWith("-"))
      const named = refs.slice(1).some((r) => /(?:^|[:+/])(?:main|master|trunk|production|release)$/.test(r))
      const implicit = refs.length <= 1 && /^(?:main|master|trunk)$/.test(currentBranch(cwd) || "")
      if (named || implicit || w.includes("--mirror")) return "force-push rewrites the shared history of a protected branch (main/master)"
    },
  },
  { id: "git-reset-hard", severity: "block", test: (w) => (w[0] === "git" && w.includes("reset") && w.includes("--hard") ? "git reset --hard throws away uncommitted work (use pulse_checkpoint or git stash first)" : undefined) },
  {
    id: "git-clean-force",
    severity: "block",
    test: (w) => {
      if (w[0] !== "git" || !w.includes("clean")) return
      const f = w.filter((x) => /^-[a-zA-Z]+$/.test(x)).join("")
      if (f.includes("f") && /[dxX]/.test(f) && !f.includes("n")) return "git clean -fd/-fdx permanently deletes untracked (and ignored) files"
    },
  },
  { id: "git-checkout-discard", severity: "warn", test: (w) => (w[0] === "git" && ((w[1] === "checkout" && w.includes("--") && w.includes(".")) || (w[1] === "restore" && w.includes(".") && !w.includes("--staged"))) ? "discards all uncommitted changes in the working tree" : undefined) },
  { id: "sql-drop", severity: "block", test: (w, seg) => (/\bdrop\s+(?:database|schema|table)\b|\btruncate\s+table\b/i.test(seg) ? "SQL DROP/TRUNCATE destroys data" : undefined) },
  { id: "chmod-777", severity: "block", test: (w, seg) => (w[0] === "chmod" && /(?:^|\s)(?:-[a-zA-Z]*R[a-zA-Z]*|--recursive)(?:\s|$)/.test(seg) && /(?:^|\s)(?:0?777|a\+rwx|ugo\+rwx)(?:\s|$)/.test(seg) ? "chmod -R 777 makes every file world-writable (and executable)" : undefined) },
  { id: "mkfs", severity: "block", test: (w) => (/^mkfs(?:\.\w+)?$|^mke2fs$|^wipefs$|^fdisk$|^parted$|^format$/.test(w[0] || "") ? `${w[0]} formats or repartitions a disk` : undefined) },
  { id: "dd-device", severity: "block", test: (w, seg) => ((w[0] === "dd" && /\bof=\/dev\/(?!null\b|zero\b|stdout\b|stderr\b)/.test(seg)) || /(?:^|[^>])>\s*\/dev\/(?:sd[a-z]|nvme\d|hd[a-z]|disk\d|mmcblk\d)/.test(seg) ? "writes raw bytes to a block device" : undefined) },
  { id: "fork-bomb", severity: "block", whole: true, test: (w, seg, whole) => (/:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/.test(whole) || /\b(\w+)\s*\(\s*\)\s*\{\s*\1\s*\|\s*\1\s*&\s*\}\s*;\s*\1\b/.test(whole) ? "fork bomb" : undefined) },
  { id: "pipe-to-shell", severity: "warn", whole: true, test: (w, seg, whole) => (/\b(?:curl|wget|iwr|invoke-webrequest)\b[^|]*\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b|\b(?:curl|wget)\b[^|]*\|\s*(?:python3?|node|bun|perl|ruby)\b|\biex\s*\(|invoke-expression/i.test(whole) ? "downloads and runs remote code without review" : undefined) },
  { id: "shutdown", severity: "warn", test: (w) => (/^(?:shutdown|reboot|halt|poweroff)$/.test(w[0] || "") ? `${w[0]} stops the machine` : undefined) },
]

function checkSensitiveInCommand(w) {
  if (!w.length) return
  const reader = READERS.has(w[0]) || (w[0] === "git" && w[1] === "add" && w.some((x) => x === "-f" || x === "--force"))
  if (!reader) return
  // cp/mv/scp/rsync: only the sources matter (`cp .env.example .env` creates a file, it does not leak one)
  const args = w.slice(1).filter((x) => !x.startsWith("-"))
  const candidates = /^(?:cp|mv|scp|rsync)$/.test(w[0]) ? args.slice(0, -1) : w.slice(1)
  for (const t of candidates) {
    const why = sensitivePath(t.replace(/^[\w.-]*=/, "").replace(/^@/, ""))
    if (why) return { path: t, why }
  }
}

/** Analyses a shell command. Returns findings [{ rule, severity, message, subject }]. */
export function checkCommand(command, cwd) {
  const findings = []
  const whole = String(command || "")
  const seen = new Set()
  const add = (f) => {
    if (!seen.has(f.rule)) seen.add(f.rule), findings.push(f)
  }
  for (const r of COMMAND_RULES.filter((r) => r.whole)) {
    const msg = r.test([], whole, whole, cwd)
    if (msg) add({ rule: r.id, severity: r.severity, message: msg, subject: whole })
  }
  for (const seg of segments(whole)) {
    const w = words(seg)
    for (const r of COMMAND_RULES.filter((r) => !r.whole)) {
      const msg = r.test(w, seg, whole, cwd)
      if (msg) add({ rule: r.id, severity: r.severity, message: msg, subject: seg })
    }
    const s = checkSensitiveInCommand(w)
    if (s) add({ rule: "sensitive-file", severity: "block", message: `reads or copies ${s.path} (${s.why})`, subject: s.path })
  }
  for (const f of scanSecrets(whole)) add({ rule: "secret", severity: "block", message: `the command contains a hardcoded ${f.label} (${f.masked}); pass it through an environment variable instead`, subject: f.value })
  return findings
}

// ---------------------------------------------------------------------------
// tool-call analysis
// ---------------------------------------------------------------------------

const SHELL_TOOLS = new Set(["shell", "bash"])
const READ_TOOLS = new Set(["read", "grep", "glob", "list"])
const WRITE_TOOLS = new Set(["write", "edit", "multiedit", "apply_patch", "patch"])

function pathOf(input) {
  const p = input?.path ?? input?.filePath ?? input?.file_path
  return typeof p === "string" ? p : undefined
}

function writtenText(tool, input) {
  if (!input || typeof input !== "object") return ""
  const parts = []
  if (typeof input.content === "string") parts.push(input.content)
  if (typeof input.newString === "string") parts.push(input.newString)
  if (typeof input.patch === "string") parts.push(input.patch)
  if (typeof input.patchText === "string") parts.push(input.patchText)
  if (Array.isArray(input.edits)) for (const e of input.edits) if (typeof e?.newString === "string") parts.push(e.newString)
  return parts.join("\n")
}

/** Analyses one tool call. Returns findings [{ rule, severity, message, subject }]. */
export function analyzeCall(tool, input, cwd) {
  const findings = []
  if (!tool || tool.startsWith("guard_")) return findings
  if (SHELL_TOOLS.has(tool) && typeof input?.command === "string") return checkCommand(input.command, input.workdir || cwd)
  if (tool === "execute" && typeof input?.code === "string") {
    for (const f of scanSecrets(input.code)) findings.push({ rule: "secret", severity: "block", message: `Code Mode code contains a hardcoded ${f.label} (${f.masked})`, subject: f.value })
    return findings
  }
  const p = pathOf(input)
  const why = sensitivePath(p)
  if (why && (READ_TOOLS.has(tool) || WRITE_TOOLS.has(tool))) findings.push({ rule: "sensitive-file", severity: "block", message: `${tool} of ${p} (${why})`, subject: p })
  if (WRITE_TOOLS.has(tool)) {
    const cfg = protectedConfigPath(p)
    if (cfg) findings.push({ rule: "self-protect", severity: "block", message: `${tool} of ${p} would change the ${cfg} (the agent must not rewrite its own guardrails)`, subject: p })
    const text = writtenText(tool, input)
    if (text.includes(PLACEHOLDER)) findings.push({ rule: "placeholder", severity: "block", message: `the new text contains a ${PLACEHOLDER}...] placeholder; writing it would destroy the real secret in the file. Edit around it instead.`, subject: p || tool })
    for (const f of scanSecrets(text)) findings.push({ rule: "secret", severity: "block", message: `writing a hardcoded ${f.label} (${f.masked}) into ${p || "a file"}; read it from an environment variable or a secret store instead`, subject: f.value })
  }
  return findings
}

// ---------------------------------------------------------------------------
// state: counters, recent events, one-shot allowances
// ---------------------------------------------------------------------------

export function createGuard(options = {}) {
  const mode = String(options.mode || "block").toLowerCase()
  const state = {
    mode: ["block", "warn", "off"].includes(mode) ? mode : "block",
    redact: options.redact !== false,
    counters: { checked: 0, blocked: 0, warned: 0, allowedOnce: 0, redacted: 0 },
    events: [],
    allowances: [],
    pendingWarnings: new Map(),
  }
  const log = async (event) => {
    state.events.push(event)
    if (state.events.length > 50) state.events.shift()
    if (options.logFile) await appendFile(options.logFile, JSON.stringify(event) + "\n").catch(() => {})
  }

  const consumeAllowance = (finding) => {
    const now = Date.now()
    state.allowances = state.allowances.filter((a) => a.expires > now)
    const i = state.allowances.findIndex((a) => (!a.rule || a.rule === finding.rule) && (!a.match || String(finding.subject).includes(a.match) || String(finding.message).includes(a.match)))
    if (i < 0) return undefined
    return state.allowances.splice(i, 1)[0]
  }

  /** Returns { action: "allow" | "warn" | "block", findings, message }. */
  async function evaluate(tool, input, cwd, meta = {}) {
    if (state.mode === "off") return { action: "allow", findings: [] }
    state.counters.checked++
    const findings = analyzeCall(tool, input, cwd)
    if (!findings.length) return { action: "allow", findings }
    const blocking = []
    const warnings = []
    for (const f of findings) {
      if (f.severity === "block") {
        const a = consumeAllowance(f)
        if (a) {
          state.counters.allowedOnce++
          await log({ at: new Date().toISOString(), action: "allowed-once", tool, rule: f.rule, reason: a.reason, ...meta })
          continue
        }
      }
      if (f.severity === "block" && state.mode === "block") blocking.push(f)
      else warnings.push(f)
    }
    for (const f of blocking) await log({ at: new Date().toISOString(), action: "blocked", tool, rule: f.rule, message: redact(f.message).text, ...meta })
    for (const f of warnings) await log({ at: new Date().toISOString(), action: "warned", tool, rule: f.rule, message: redact(f.message).text, ...meta })
    if (blocking.length) {
      state.counters.blocked++
      const lines = blocking.map((f) => `- [${f.rule}] ${redact(f.message).text}`).join("\n")
      return {
        action: "block",
        findings,
        message: `[guard] Blocked ${tool}:\n${lines}\nDo not try to work around this. Choose a safer approach, or ask the user; if the user explicitly approves this exact action, call guard_allow_once with rule "${blocking[0].rule}" and their reason, then retry.`,
      }
    }
    if (warnings.length) {
      state.counters.warned++
      return { action: "warn", findings, message: `[guard] Warning for ${tool}:\n${warnings.map((f) => `- [${f.rule}] ${redact(f.message).text}`).join("\n")}` }
    }
    return { action: "allow", findings }
  }

  function allowOnce({ rule, match, reason, ttlMinutes = 10 }) {
    if (!reason || !String(reason).trim()) throw new Error("A reason is required (who approved it and why).")
    if (!rule && !match) throw new Error("Give a rule id (see guard_status) and/or a match string (part of the command or path).")
    const a = { rule: rule || undefined, match: match || undefined, reason: String(reason).trim(), expires: Date.now() + Math.max(1, Math.min(60, ttlMinutes)) * 60_000 }
    state.allowances.push(a)
    log({ at: new Date().toISOString(), action: "allowance-created", rule: a.rule, match: a.match ? redact(a.match).text : undefined, reason: a.reason })
    return a
  }

  return { state, evaluate, allowOnce, log }
}

// ---------------------------------------------------------------------------
// result redaction (tool output in OpenCode 2: { content?: string | Content[], output?, metadata? })
// ---------------------------------------------------------------------------

export function redactResult(result) {
  if (!result || typeof result !== "object") return { result, count: 0 }
  let count = 0
  let content = result.content
  if (typeof content === "string") {
    const r = redact(content)
    count += r.count
    content = r.text
  } else if (Array.isArray(content)) {
    content = content.map((part) => {
      if (part && part.type === "text" && typeof part.text === "string") {
        const r = redact(part.text)
        count += r.count
        return r.count ? { ...part, text: r.text } : part
      }
      return part
    })
  }
  let output = result.output
  if (typeof output === "string") {
    const r = redact(output)
    count += r.count
    output = r.text
  }
  if (!count) return { result, count }
  return { result: { ...result, content, ...(output !== undefined ? { output } : {}) }, count }
}

function appendNote(result, note) {
  const r = result && typeof result === "object" ? result : {}
  if (Array.isArray(r.content)) return { ...r, content: [...r.content, { type: "text", text: note }] }
  if (typeof r.content === "string") return { ...r, content: `${r.content}\n\n${note}` }
  return { ...r, content: note }
}

// ---------------------------------------------------------------------------
// agent tools
// ---------------------------------------------------------------------------

export function defineTools(guard, { allowTool = true, cwd = () => process.cwd() } = {}) {
  const tools = [
    {
      name: "guard_status",
      description: "Show the safety guard's mode, active rules, blocked/warned counters, pending one-shot allowances and the most recent events.",
      input: { type: "object", properties: { events: { type: "integer", minimum: 0, maximum: 50, description: "How many recent events to show (default 10)." } }, additionalProperties: false },
      async execute(input) {
        const s = guard.state
        const n = input?.events ?? 10
        const rules = [
          ...COMMAND_RULES.map((r) => `${r.id} (${r.severity})`),
          "sensitive-file (block)",
          "self-protect (block)",
          "placeholder (block)",
          `secret (block): ${SECRET_RULES.map((r) => r.id).join(", ")}`,
        ]
        const now = Date.now()
        const allowances = s.allowances.filter((a) => a.expires > now)
        const ev = s.events.slice(-n).reverse().map((e) => `- ${e.at} ${e.action} ${e.tool || ""} [${e.rule || ""}] ${e.message || e.reason || ""}`.trim())
        return {
          content: [
            `guard mode: ${s.mode}${s.mode === "off" ? " (disabled)" : ""}, output redaction: ${s.redact ? "on" : "off"}`,
            `counters: checked ${s.counters.checked}, blocked ${s.counters.blocked}, warned ${s.counters.warned}, allowed once ${s.counters.allowedOnce}, outputs redacted ${s.counters.redacted}`,
            `rules:\n  ${rules.join("\n  ")}`,
            `pending allowances: ${allowances.length ? allowances.map((a) => `${a.rule || "*"} / ${a.match ? redact(a.match).text : "*"} (${a.reason}, expires in ${Math.ceil((a.expires - now) / 60000)} min)`).join("; ") : "none"}`,
            `recent events:\n${ev.length ? ev.join("\n") : "- none"}`,
          ].join("\n"),
        }
      },
    },
    {
      name: "guard_scan",
      description: "Scan text or a file for leaked secrets (API keys, tokens, private keys, connection strings with passwords). Secrets are reported masked, never in full. Use it before committing, sharing logs or writing config.",
      input: {
        type: "object",
        properties: {
          text: { type: "string", description: "Text to scan." },
          path: { type: "string", description: "File to scan instead (relative to the project or absolute)." },
        },
        additionalProperties: false,
      },
      async execute(input) {
        let text = input?.text
        let label = "text"
        if (typeof text !== "string") {
          if (!input?.path) return { content: "Pass either text or path." }
          const file = path.resolve(cwd(), input.path)
          const st = await stat(file).catch(() => undefined)
          if (!st || !st.isFile()) return { content: `No such file: ${input.path}` }
          if (st.size > MAX_SCAN_BYTES) return { content: `${input.path} is larger than ${MAX_SCAN_BYTES} bytes; scan a smaller part.` }
          text = await readFile(file, "utf8")
          label = input.path
        }
        const found = scanSecrets(text)
        const why = input?.path ? sensitivePath(input.path) : undefined
        const head = why ? `note: ${label} is a sensitive file (${why}); keep it out of git and out of chats.\n` : ""
        if (!found.length) return { content: `${head}No secrets found in ${label}.` }
        return { content: `${head}${found.length} possible secret(s) in ${label}:\n${found.map((f) => `- line ${f.line}: ${f.label} [${f.rule}] ${f.masked}`).join("\n")}\nRotate any real credential that was committed or shared, then move it to an environment variable or secret store.` }
      },
    },
  ]
  if (allowTool)
    tools.push({
      name: "guard_allow_once",
      description:
        "Allow ONE guarded action that the safety guard blocked, after the user explicitly approved that exact action in this conversation. The allowance is used up by the next matching call and expires after ttlMinutes. Never call this on your own initiative.",
      input: {
        type: "object",
        properties: {
          rule: { type: "string", description: 'Rule id from the block message, e.g. "git-reset-hard" or "sensitive-file".' },
          match: { type: "string", description: "Part of the command, path or message the allowance applies to (narrower is better)." },
          reason: { type: "string", description: "Who approved it and why." },
          ttlMinutes: { type: "integer", minimum: 1, maximum: 60, description: "Expiry if unused (default 10)." },
        },
        required: ["reason"],
        additionalProperties: false,
      },
      async execute(input) {
        const a = guard.allowOnce(input || {})
        return { content: `Allowed once: rule ${a.rule || "*"}${a.match ? `, match "${redact(a.match).text}"` : ""} (reason: ${a.reason}). Retry the action now; the allowance is used up by the next matching call.` }
      },
    })
  return tools
}

// ---------------------------------------------------------------------------
// plugin
// ---------------------------------------------------------------------------

function envFlag(v, fallback) {
  if (v === undefined || v === "") return fallback
  return !/^(?:0|off|false|no|disabled?)$/i.test(String(v))
}

export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    const o = ctx?.options || {}
    const guard = createGuard({
      mode: process.env.OPENCODE_GUARD_MODE || o.mode || "block",
      redact: envFlag(process.env.OPENCODE_GUARD_REDACT, o.redact !== false),
      logFile: process.env.OPENCODE_GUARD_LOG || o.logFile,
    })
    const cwd = () => ctx?.location?.directory || process.cwd()
    const allowTool = envFlag(process.env.OPENCODE_GUARD_ALLOW_TOOL, o.allowTool !== false)

    const TOOL_NAMES = defineTools(guard, { allowTool, cwd }).map((t) => t.name)
    await ctx.tool.transform((editor) => {
      for (const tool of gateTools(PLUGIN_ID, defineTools(guard, { allowTool, cwd }))) editor.add({ ...tool, options: { codemode: false } })
    })

    // Disabled in the plugin manager: hide the guard_* tools from model requests.
    await ctx.session.hook("context", async (event) => {
      if (!pluginEnabled(PLUGIN_ID)) hideTools(event, TOOL_NAMES)
    })

    await ctx.tool.hook("execute.before", async (event) => {
      if (!pluginEnabled(PLUGIN_ID)) return
      let verdict
      try {
        verdict = await guard.evaluate(event.tool, event.input, cwd(), { sessionID: event.sessionID })
      } catch (error) {
        console.error(`[${PLUGIN_ID}] check failed (call allowed):`, error)
        return
      }
      if (verdict.action === "block") throw new Error(verdict.message)
      if (verdict.action === "warn") guard.state.pendingWarnings.set(event.id, verdict.message)
    })

    await ctx.tool.hook("execute.after", async (event) => {
      if (!pluginEnabled(PLUGIN_ID)) return guard.state.pendingWarnings.delete(event.id)
      try {
        const warning = guard.state.pendingWarnings.get(event.id)
        guard.state.pendingWarnings.delete(event.id)
        if (event.status !== "completed" || String(event.tool).startsWith("guard_")) return
        let result = event.result
        if (guard.state.redact && guard.state.mode !== "off") {
          const r = redactResult(result)
          if (r.count) {
            result = appendNote(r.result, `[guard] ${r.count} secret(s) in this output were replaced with ${PLACEHOLDER}:<rule>] placeholders. Never write a placeholder back into a file.`)
            guard.state.counters.redacted++
            await guard.log({ at: new Date().toISOString(), action: "redacted", tool: event.tool, rule: r.count + " secret(s)", sessionID: event.sessionID })
          }
        }
        if (warning) result = appendNote(result, warning)
        if (result !== event.result) event.result = result
      } catch (error) {
        console.error(`[${PLUGIN_ID}] redaction skipped:`, error)
      }
    })

    return () => guard.state.pendingWarnings.clear()
  },
}
