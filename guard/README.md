# guard: safety and secret shield for OpenCode 2.x

One drop-in file (`guard.js`). No `npm install`, no build, no server, no API key, no network.

It sits in front of every tool call the agent makes and stops the few actions that can really hurt you: wiping a folder, rewriting `main`, leaking a token into a file or a command, or reading your `.env` and SSH keys into the chat. It also redacts secrets from tool output before the model sees them.

> This is a heuristic guardrail, **not a sandbox**. A determined agent can still obfuscate a command or write a script and run it later. For real isolation use a container or VM.

## What it blocks

| area | examples | verdict |
|---|---|---|
| destructive shell | `rm -rf /`, `rm -rf ~`, `rm -rf $HOME`, `sudo rm -rf --no-preserve-root /`, `bash -c "rm -rf /*"`, `Remove-Item -Recurse -Force C:\` | block |
| git history / work loss | `git push --force` (or `-f`, `--force-with-lease`, `+main`) to `main`/`master`, a bare `git push -f` while on `main`, `git reset --hard`, `git clean -fdx` | block |
| data loss | `DROP DATABASE`, `DROP TABLE`, `DROP SCHEMA`, `TRUNCATE TABLE` | block |
| system | `chmod -R 777`, `mkfs.*`, `wipefs`, `fdisk`, `dd of=/dev/sda`, `> /dev/nvme0n1`, fork bombs | block |
| hardcoded secrets in `write`/`edit`, shell commands and Code Mode code | GitHub `ghp_`/`github_pat_`, GitLab `glpat-`, OpenAI/Anthropic `sk-…`, AWS `AKIA…`, Slack `xox…` + webhooks, Discord tokens + webhooks, Stripe `sk_live_`, Google `AIza…`, npm `npm_…`, `-----BEGIN … PRIVATE KEY-----`, `postgres://user:<real password>@…`, `Password=…;` | block |
| sensitive files (`read`, `write`, `edit`, `grep`, and `cat`/`cp`/`curl -F @…`/`scp` in shell) | `.env`, `.env.local`, `.env.production`, `id_rsa`, `id_ed25519`, `*.pem`, `*.key`, `*.p12`, `.git-credentials`, `.netrc`, `~/.aws/credentials`, `*.tfstate` | block |
| self-protection | writing `opencode.json(c)`, anything in an OpenCode `plugins/` folder, or the [injection-guard](../injection-guard/README.md) state (`opencode/injection-guard/`) | block |
| redaction placeholder | writing a `[guard:redacted:…]` placeholder back into a file (it would destroy the real secret) | block |
| warnings only | `curl … \| bash`, `iex (…)`, `git checkout -- .`, `git restore .`, `shutdown`/`reboot` | warn |

Not flagged, on purpose: `rm -rf node_modules dist`, `git push -f origin feature/x`, `git clean -n`, `chmod +x`, `cat .env.example`, `cp .env.example .env`, `process.env.API_KEY`, `postgres://user:password@localhost` and `${DB_PASSWORD}`-style placeholders, the documented `AKIAIOSFODNN7EXAMPLE` key.

**Block** throws inside OpenCode's `execute.before` hook: that one call fails and the model gets the reason plus what to do instead. **Warn** lets the call run and appends the warning to its result, so the model sees it.

## Secret redaction in tool output

After every tool call, secrets in the output (a `read` of a config file, a `shell` that prints a token, a `webfetch`, …) are replaced with `[guard:redacted:<rule>]` before the result is stored in the session or sent to the model provider. The file on disk is unchanged. A note tells the model never to write a placeholder back, and the guard refuses such a write.

## Tools for the agent

| tool | what it does |
|---|---|
| `guard_status` | mode, every active rule, counters (checked / blocked / warned / allowed once / outputs redacted), pending allowances, recent events |
| `guard_scan` | scans text or a file (`{ "path": "config/app.yml" }`) for secrets and reports them **masked** (`ghp_…(40 chars)`, line number). Handy before a commit or before pasting logs |
| `guard_allow_once` | one explicit bypass after **you** approved it: `{ "rule": "git-reset-hard", "match": "HEAD~1", "reason": "user approved dropping the spike" }`. Used up by the next matching call, expires after 10 minutes if unused. Every use is logged in `guard_status` |

If you never want the agent to bypass anything, start OpenCode with `OPENCODE_GUARD_ALLOW_TOOL=off`; the tool then disappears.

## Plugin manager

`/pm` (the [plugin manager](../manager/README.md)) can switch guard off and on live, but only **you** can do that: the agent's `plugins_toggle` refuses to disable guard. Guard in turn blocks agent writes to the toggle state (`plugins-state.json`) and `cli.json`, the same way it protects `opencode.json`.

## Install

Copy `guard.js` into `~/.config/opencode/plugins/` (Windows: `%USERPROFILE%\.config\opencode\plugins\`) or `<project>/.opencode/plugins/`, then restart OpenCode (`opencode service restart`).

## Configuration

| environment variable | values | default |
|---|---|---|
| `OPENCODE_GUARD_MODE` | `block` · `warn` (never block, only warn) · `off` | `block` |
| `OPENCODE_GUARD_REDACT` | `on` · `off` (secret redaction in tool output) | `on` |
| `OPENCODE_GUARD_ALLOW_TOOL` | `on` · `off` (offer `guard_allow_once`) | `on` |
| `OPENCODE_GUARD_LOG` | path of a JSONL audit log (secrets are never written to it) | unset |

The same settings work as plugin options (`mode`, `redact`, `allowTool`, `logFile`) in `opencode.json`.

## How it hooks into OpenCode 2

Verified against `@opencode/cli` 2.4.2:

- `ctx.tool.hook("execute.before", e => …)`: reads `e.tool` / `e.input`, throws to fail the call.
- `ctx.tool.hook("execute.after", e => …)`: replaces `e.result` with the redacted version and appends warnings.
- `ctx.tool.transform(editor => editor.add(…))`: registers the three tools (`codemode: false`, so they stay on the native tool list).

Calls made from inside Code Mode (`execute`) go through the same hook, and the Code Mode source itself is scanned for secrets.

## Tests

```bash
bun guard/test.mjs    # or: node guard/test.mjs (Node 22+)
```

11 test groups covering every rule (positive and negative cases), the secret scanner (every token type, placeholders, entropy), redaction, modes, one-shot allowances, the full hook wiring and the plugin-manager toggle. The fake tokens are assembled at runtime, so the test file contains no real-looking secret.

In the `@opencode/cli` 2.4.2 end-to-end run (with memory, speed and pulse loaded too), the guard blocked a `write` with a GitHub token, `git reset --hard` and a `read` of `.env`. It redacted a token and an AWS key in a `read` result before the model saw them, and attached a warning to `git checkout -- .`.

## Credits

Written from scratch. Ideas taken (no code) from [gigi206/opencode-guard](https://github.com/gigi206/opencode-guard): self-protection and refusing to write placeholders back. More ideas came from [impacte-tech/opencode-bunker](https://github.com/impacte-tech/opencode-bunker) (credential paths) and [red-orbita/opencode-security-agent](https://github.com/red-orbita/opencode-security-agent) (exfiltration patterns).
