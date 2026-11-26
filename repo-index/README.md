# repo-index

Instant navigation for **huge multi-project repositories** in OpenCode 2.x, in one drop-in file
(`repo-index.js`, zero dependencies). Built for a 168-project C#/.NET solution with WinForms and WCF, but it
also understands Node, Rust and Python workspaces.

It **runs by itself**. Say *"najdi bug ve FileExplorer, refresh stromu nefunguje"* and, before the model
answers, it already has the right project, who depends on it, and the matching symbols with `file:line`. You
don't have to name a tool, and a small repository gets nothing (zero tokens).

## What happens automatically

1. **First prompt in a workspace:** the index is built in the background (168 projects / 2,700 files took
   0.19 s). The first model request waits up to 4 s for it; if it takes longer, the navigator starts with
   the next request.
2. **Every model request in a large repo** (≥ `OPENCODE_REPO_INDEX_THRESHOLD` projects, default 10) gets a
   compact `<monorepo-navigator>` block of about 300 tokens:
   - the rules for working in a huge solution: locate first, never grep, build or test the whole solution,
     build only the touched projects and test only the affected test projects;
   - an **auto-lookup for your latest prompt**: matching projects with their reverse dependents, the top
     symbols, and the files to open first. Czech and English filler words are ignored, and CamelCase
     identifiers are searched first.
3. **Every new prompt** triggers a quiet incremental refresh (at most every 15 s). Only files whose mtime or
   size changed are re-parsed, which takes about 15 ms when nothing changed.
4. **Files the agent writes or edits** are re-indexed right after the write (`execute.after`, ~1 ms), so a
   class it has just created can be found immediately.

Example block (168-project fixture, prompt *"najdi bug ve FileExplorer, refresh stromu nefunguje"*):

```
<monorepo-navigator projects="168" files="2699" symbols="5444" solutions="1">
This workspace is a large multi-project repository (168 projects). Work scoped, not repo-wide:
- Locate before reading: repo_find_symbol (...), repo_find_project, repo_project_graph (...). Do not grep or list the whole repo blindly.
- Never build or test the whole solution. Build only touched projects: dotnet build <path>.csproj (...)
- ...
Auto-lookup for the latest request (terms: fileexplorer, refresh, stromu):
Projects:
- Contoso.UI.FileExplorer (src/UI/Contoso.UI.FileExplorer/Contoso.UI.FileExplorer.csproj, WinExe net8.0-windows; 5 deps) <- nothing depends on it
Symbols:
- method FileExplorerForm.RefreshView — src/UI/Contoso.UI.FileExplorer/FileExplorerForm.cs:15
Verify with repo_find_symbol / repo_project_graph before editing; this lookup is heuristic.
</monorepo-navigator>
```

The full playbook lives in the [`monorepo-navigator` skill](https://github.com/xTryhard8723/opencode-skills/tree/main/monorepo-navigator).
The block points to it, and the plugin manager's skill router suggests it when it fits.

## Tools (manual use is still available)

| tool | what it does |
|---|---|
| `repo_index_build` | refresh now (`force: true` re-parses everything). Normally not needed. |
| `repo_find_project` | find projects by name or words (`"file explorer"`, `"order service"`): path, kind, framework, output type, tags (`sdk`/`legacy`, `winforms`, `wcf`, `test`), solutions |
| `repo_project_graph` | direct and transitive **dependencies** and **reverse dependents** (marked `(test)`), unresolved references, number of source files. This is your build/test scope. |
| `repo_find_symbol` | full-text symbol search with `kind` / `project` filters. Kinds: `class`, `interface`, `record`, `struct`, `enum`, `wcf-contract`, `wcf-operation`, `wcf-service`, `data-contract`, `form`, `usercontrol`, `method`, `function`, `const`, `type`, `file`. Returns `file:line`. |

## What is parsed

- **Solutions:** `.sln` (classic, backslash paths) and `.slnx`.
- **Projects:**
  - `.csproj` / `.fsproj` / `.vbproj`, SDK-style and legacy (`TargetFrameworkVersion`): AssemblyName, TargetFramework(s), OutputType, `<ProjectReference>`, WinForms/WCF/test detection;
  - `package.json` (workspace deps by name);
  - `Cargo.toml` (path deps);
  - `pyproject.toml`.
- **Symbols:**
  - C# types, plus `[ServiceContract]` interfaces, `[OperationContract]` methods, `[ServiceBehavior]` classes, `[DataContract]` classes, `: Form` and `: UserControl` classes, and methods with an access modifier (private event handlers included);
  - TS/JS `export`s and Python top-level `def`/`class`;
  - every file name.
  
  `*.Designer.cs`, `*.g.cs` and `AssemblyInfo.cs` are skipped. `bin/`, `obj/`, `node_modules/`, `packages/` and dot-folders (except `.github`) are ignored.

## Benchmarks (synthetic WinForms + WCF solution, `bun repo-index/bench.mjs 168 15`)

| | Bun 1.4.4 · 168 projects × 15 files | Node 24.22.1 · same | Bun · 168 × 60 files |
|---|---|---|---|
| files / symbols / project refs | 2,689 / 5,444 / 495 | same | 10,249 / 22,076 / 495 |
| cold build | 186 ms | 198 ms | 606 ms |
| warm refresh, nothing changed | 15 ms | 18 ms | 46 ms |
| 10 new files / 1 `.csproj` changed | 15 / 22 ms | 18 / 24 ms | 46 / 46 ms |
| re-index 1 file after an agent write | 1.1 ms | 0.8 ms | 1.1 ms |
| `repo_find_project` / exact `repo_find_symbol` | 0.08 / 0.08 ms | 0.09 / 0.09 ms | 0.08 / 0.07 ms |
| fuzzy symbol search `"order validat"` | 2.4 ms | 2.0 ms | 8.1 ms |
| `repo_project_graph` (14 direct / 50 transitive dependents) | 0.5 ms | 0.8 ms | 0.9 ms |
| auto-lookup per prompt | 1.2 ms | 1.4 ms | 2.2 ms |
| index size on disk | 8.0 MB (incl. WAL) | 5.8 MB | 21.7 MB |

Measured on 2026-11-26 in a Linux container, with a warm file cache.

## Settings

| env (or plugin option) | default | meaning |
|---|---|---|
| `OPENCODE_REPO_INDEX_AUTO` (`auto`) | `on` | automatic build + `<monorepo-navigator>`; `off` = tools only |
| `OPENCODE_REPO_INDEX_THRESHOLD` (`threshold`) | `10` | projects needed to count as a large repo |
| `OPENCODE_REPO_INDEX_REFRESH_MS` (`refreshMs`) | `15000` | min. gap between automatic refreshes |
| `OPENCODE_REPO_INDEX_WAIT_MS` (`waitMs`) | `4000` | how long the first request waits for the first build |
| `OPENCODE_REPO_INDEX_MAX_FILES` (`maxFiles`) | `300000` | safety cap |
| `OPENCODE_REPO_INDEX_DIR` (`dir`) | `<cache>/opencode/repo-index` | where the index databases live |

- `<cache>` is `$XDG_CACHE_HOME`, else `%LOCALAPPDATA%` on Windows, else `~/.cache`.
- Each workspace gets its own `<name>-<hash>.sqlite`. Nothing is written into the repository.
- Delete the folder to reset.
- `/pm` (the plugin manager) switches the plugin off and on live. While it is off, there is no navigator and its tools are removed from requests.

## Install

```bash
mkdir -p ~/.config/opencode/plugins && cp /tmp/opencode-plugins/repo-index/repo-index.js ~/.config/opencode/plugins/
```

On Windows: `Copy-Item "$env:TEMP\opencode-plugins\repo-index\repo-index.js" (Join-Path $HOME ".config\opencode\plugins") -Force`.
Restart OpenCode once. Only `repo-index.js` is needed: `test.mjs`, `bench.mjs` and `fixture.mjs` are for development.

## Limits

- Symbol extraction uses fast regexes, not Roslyn. Unusual formatting can be missed: a type or method declared on the same line as its parent, or a method without an access modifier. VB and F# files are indexed by file name only.
- `package.json` dependencies are matched by package name. Conditional/MSBuild-property `ProjectReference` paths show up as unresolved.
- The auto-lookup is a heuristic hint. The block tells the model to verify it with the tools before editing.
- Measured on Linux only. Windows paths are normalized to `/` in the index (no Windows run yet).

## Development

```bash
bun repo-index/test.mjs        # node repo-index/test.mjs works too (Node 22.5+ for node:sqlite)
bun repo-index/bench.mjs 168 15
```
