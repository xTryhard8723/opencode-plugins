# pulse: git time-travel checkpoints and session telemetry for OpenCode 2.x

One drop-in file (`pulse.js`). No `npm install`, no build, no server. Needs `git` 2.23+ on `PATH`.

**Undo any agent turn, without touching your git state.** Before the first file change of every prompt, pulse saves a snapshot of the whole working tree. You can also save one yourself before a risky refactor. Later you can diff against any snapshot, or restore one file or everything.

## How checkpoints work (and why they are safe)

A checkpoint is a real git commit of your working tree, **tracked and untracked files** (`.gitignore` is respected). It is built with a throw-away index:

```
GIT_INDEX_FILE=<tmp copy> git add -A   →   git write-tree   →   git commit-tree   →   refs/opencode-pulse/<id>
```

- Your files, **your index (staged changes), your branch, `HEAD` and `git stash list` are never modified.** It is not `git stash`, and nothing appears in `git log`.
- The hidden ref `refs/opencode-pulse/<id>` keeps the snapshot safe from `git gc`. It is not pushed (only branches and tags are pushed by default).
- Metadata (id, label, time, changed-file count) lives in `.git/opencode-pulse-checkpoints.json`, inside `.git`, so it is never committed.
- Identical snapshots are de-duplicated. Retention: 100 checkpoints, of which at most 40 are automatic. The oldest automatic ones are pruned first, together with their refs.

## Tools for the agent

| tool | what it does |
|---|---|
| `pulse_checkpoint` | `{ "label": "before auth refactor" }`: save a checkpoint now |
| `pulse_checkpoints` | list checkpoints: `#n`, id, time (UTC), label, files changed vs `HEAD`, branch |
| `pulse_diff` | diff between a checkpoint and the **current working tree, untracked files included**. `{ "checkpoint": "#2", "paths": ["src"], "stat": true }` |
| `pulse_restore` | restore `paths` (or the whole tree) to a checkpoint. **First saves a safety checkpoint of the current state**, so every restore can be undone. Files created after the checkpoint are deleted. The index and ignored files are not touched |
| `pulse_stats` | session telemetry: prompts, model requests, approximate context size (last/peak), calls/errors/avg/max duration per tool, the slowest tool, files modified, recent errors |

Checkpoints can be referenced by id (`6846e368`), position (`#1`), label (`"before auth refactor"`, partial match is fine) or `latest`.

Just ask in plain language: *"undo what you did in the last prompt"*, *"show me what changed since the checkpoint before the refactor"*, *"restore only src/auth.ts from #3"*, *"how much context are we using?"*

## Automatic checkpoints

On by default. Before the **first** file-changing tool call of each prompt (`write`, `edit`, `apply_patch`, or a shell command that clearly changes files such as `sed -i`, `rm`, `mv`, `>`, `git checkout/reset/rebase/…`, `npm install`), pulse saves `[auto] auto: before edit (prompt 3)`. One per prompt, and only if something changed since the last checkpoint. Turn it off with `OPENCODE_PULSE_AUTO_CHECKPOINT=off` (the old name `OPENCODE_PULSE_AUTO` still works).

**Huge-repo safeguard.** A checkpoint snapshots the whole working tree, which is cheap in a normal repo but can cost seconds in a monorepo. In the default `auto` mode pulse first counts the tracked files (`git ls-files`, from the index, so it is fast) and **pauses automatic checkpoints** for a repository with more than 5,000 tracked files or more than 20 `.csproj`/`.fsproj`/`.vbproj` files. It also pauses when one automatic checkpoint takes longer than 2 s. `pulse_stats` shows the reason, for example `auto-checkpoint: paused for this repo: 168 project files > OPENCODE_PULSE_MAX_PROJECTS=20`. Manual `pulse_checkpoint`, diff and restore always work. Force automatic checkpoints with `OPENCODE_PULSE_AUTO_CHECKPOINT=on`.

**Plugin manager.** `/pm` switches pulse off and on live. While it is off, no checkpoints are taken, no telemetry is recorded and its tools are hidden.

Outside a git repository the automatic checkpoint is silently skipped and the checkpoint tools explain that `git init` is needed. Telemetry still works.

## Install

Copy `pulse.js` into `~/.config/opencode/plugins/` (Windows: `%USERPROFILE%\.config\opencode\plugins\`) or `<project>/.opencode/plugins/`, then restart OpenCode (`opencode service restart`).

## Configuration

| environment variable | values | default |
|---|---|---|
| `OPENCODE_PULSE_AUTO_CHECKPOINT` | `auto` (pause in huge repos) · `on` (always) · `off` | `auto` |
| `OPENCODE_PULSE_MAX_FILES` | tracked files above which `auto` pauses | `5000` |
| `OPENCODE_PULSE_MAX_PROJECTS` | .NET project files above which `auto` pauses | `20` |
| `OPENCODE_PULSE_MAX_MS` | an automatic checkpoint slower than this pauses `auto` | `2000` |
| `OPENCODE_PULSE_KEEP` | maximum checkpoints kept (min 5) | `100` |

Also available as plugin options (`autoCheckpoint`, `maxFiles`, `maxProjects`, `maxMs`, `keep`).

Remove all checkpoints of a repository:

```bash
git for-each-ref --format="%(refname)" refs/opencode-pulse/ | xargs -n1 git update-ref -d
rm .git/opencode-pulse-checkpoints.json
```

## How it hooks into OpenCode 2

Verified against `@opencode/cli` 2.4.2:

- `ctx.tool.hook("execute.before")`: starts the timer for a call and takes the automatic checkpoint before the first change of a prompt.
- `ctx.tool.hook("execute.after")`: records duration, status (`completed`/`error`) and modified files.
- `ctx.session.hook("prompt")`: starts a new "turn" (it re-arms the automatic checkpoint).
- `ctx.session.hook("context")`: measures every model request (messages + system + tool schemas).
- `ctx.tool.transform(editor => editor.add(…))`: registers the five tools.

Calls blocked by another plugin's `execute.before` (for example the guard) never run, so they are not counted as tool calls here. `guard_status` counts them.

## Tests

```bash
bun pulse/test.mjs    # or: node pulse/test.mjs (Node 22+)
```

11 test groups in throw-away repositories. They prove that worktree, index, `HEAD` and the stash list are byte-identical after a checkpoint, and that untracked files are captured and ignored files are not. They also cover diffs with untracked files, single-file and full restores, undoing a restore, paths with spaces and non-ASCII characters, repositories without commits, retention/ref pruning, telemetry, the full hook wiring, the huge-repo safeguard and the plugin-manager toggle.

In the `@opencode/cli` 2.4.2 end-to-end run, pulse took an automatic checkpoint before the agent's first `write`. The diff against it showed a new file, an appended line and a deleted untracked folder. `pulse_restore` brought all three back, and the stash list stayed empty.
