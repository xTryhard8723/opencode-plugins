# auto-verify

Instant syntax and build check right after the agent edits a file, for **OpenCode 2.x**. A single file with no
dependencies. Copy `auto-verify.js` into `~/.config/opencode/plugins/` and restart OpenCode.

When a `write` / `edit` / `patch` produces a broken file, the error is appended **to that same tool result**, so the
model sees it and fixes it in the next step, before it tells you it is done. Passing checks add nothing (no extra tokens).

```text
Created file successfully: cfg.json
[auto-verify] ✗ cfg.json has json errors. Fix them before you continue or report done:
  line 1, col 10: expected a "quoted" property name, found ","
    { "a": 1,, }
```

## What is checked

| file | check | typical time |
|---|---|---|
| `.json`, `.jsonc`, `tsconfig*.json`, `.code-workspace` | in-process `JSON.parse` (comments and trailing commas allowed for JSONC), with line/column | < 1 ms |
| `.js` `.mjs` `.cjs` `.jsx` `.ts` `.tsx` `.mts` `.cts` | in-process `Bun.Transpiler` syntax check (OpenCode runs on Bun, so nothing is spawned) | 1-3 ms |
| `.csproj` `.vbproj` `.fsproj` `.props` `.targets` `.xml` `.xaml` `.config` `.resx` `.nuspec` `.svg` ... | in-process XML well-formedness: matching tags, quoted/duplicate attributes, `&`, comments, CDATA, one root | < 1 ms |
| `.cs` `.vb` `.fs` | `dotnet build <nearest project file> --no-restore --no-dependencies -v q -nologo` — the nearest `.csproj`/`.vbproj`/`.fsproj` at most 5 folders up, **never a whole solution** | seconds |
| `.py` | `python3` / `python` / `py -3` with `ast.parse` (writes no `__pycache__`) | ~50 ms |

Safeguards: files outside the workspace, binary files and files over 2 MB are skipped; a missing `dotnet` or `python`
is noted once and never fails the tool call; every external check has a timeout; output is cut to the first 15
error lines; the same project is not rebuilt within the cooldown (8 s) and concurrent edits of one project share a
single build; an unrestored project (`NETSDK1004`) is reported as skipped, not as an error.

## Tools

| tool | what it does |
|---|---|
| `verify_file` | check any file now (ignores the dotnet cooldown) |
| `verify_status` | settings, pass/fail/skip counters and the last checks |

## Configuration (environment variables)

| variable | default | meaning |
|---|---|---|
| `OPENCODE_AUTOVERIFY` | `on` | automatic checks after edits (`verify_file` always works) |
| `OPENCODE_AUTOVERIFY_DOTNET` | `on` | targeted `dotnet build` after `.cs`/`.vb`/`.fs` edits; `off` for syntax-only checks |
| `OPENCODE_AUTOVERIFY_DOTNET_TIMEOUT` | `30` | seconds; a slower build is stopped and reported as skipped |
| `OPENCODE_AUTOVERIFY_DOTNET_COOLDOWN` | `8` | seconds between automatic builds of the same project |
| `OPENCODE_AUTOVERIFY_TIMEOUT` | `10` | seconds for node/python/bun checks |
| `OPENCODE_AUTOVERIFY_MAX_LINES` | `15` | error lines shown |
| `OPENCODE_AUTOVERIFY_MAX_KB` | `2048` | larger files are skipped |
| `OPENCODE_AUTOVERIFY_REPORT_OK` | `off` | `on` also appends a one-line ✓ after passing checks |

Big .NET solutions: the build is scoped to one project with `--no-dependencies`, so the referenced projects must
have been built once (normal after the first full build). On a very slow machine raise the timeout or set
`OPENCODE_AUTOVERIFY_DOTNET=off` and keep the fast syntax checks.

Switch it on/off live with `/pm` (soft toggle). Tests: `bun auto-verify/test.mjs` or `node auto-verify/test.mjs`.
