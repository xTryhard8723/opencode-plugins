// Benchmark: repo-index on a synthetic 168-project WinForms + WCF solution.
// Run: bun bench.mjs [projects=168] [filesPerProject=15]
import os from "node:os"
import path from "node:path"
import { rmSync, statSync, utimesSync, writeFileSync, readFileSync } from "node:fs"
import { makeSolution } from "./fixture.mjs"
import { createIndex, navigatorLookup, navigatorRules } from "./repo-index.js"

const projects = Number(process.argv[2] || 168)
const per = Number(process.argv[3] || 15)
const runtime = typeof globalThis.Bun !== "undefined" ? `bun ${Bun.version}` : `node ${process.version}`
const root = path.join(os.tmpdir(), `oc-repo-index-bench-${projects}x${per}`)
const db = path.join(os.tmpdir(), `oc-repo-index-bench-${projects}x${per}.sqlite`)
rmSync(root, { recursive: true, force: true })
for (const f of [db, db + "-wal", db + "-shm"]) rmSync(f, { force: true })
const fx = makeSolution(root, { projects, filesPerProject: per })
console.log(`${runtime}: fixture ${fx.projects} projects, ${fx.files} .cs files in ${root}`)

const t = async (label, fn, n = 1) => {
  const t0 = performance.now()
  let r
  for (let i = 0; i < n; i++) r = await fn()
  const ms = (performance.now() - t0) / n
  console.log(`${label.padEnd(44)} ${ms.toFixed(2).padStart(9)} ms${n > 1 ? ` (avg of ${n})` : ""}`)
  return r
}

let idx = createIndex({ root, dbFile: db })
const cold = await t("cold build (empty index)", () => idx.build())
console.log("   ", JSON.stringify({ projects: cold.projects, files: cold.files, symbols: cold.symbols, edges: cold.edges, walkMs: cold.walkMs }))
await t("warm refresh, nothing changed", () => idx.build(), 5)
// touch 10 files
const victims = fx.list.slice(0, 10).map((p) => path.join(root, p.dir, `${p.name}.csproj`))
const later = new Date(Date.now() + 5000)
const csFiles = fx.list.slice(50, 60).map((p) => path.join(root, p.dir))
let k = 0
for (const d of csFiles) {
  const f = path.join(d, readFileSync(path.join(root, fx.list[50 + k].dir, `${fx.list[50 + k].name}.csproj`), "utf8") ? "" : "", "")
  k++
}
const changed = []
for (const p of fx.list.slice(50, 60)) {
  const file = path.join(root, p.dir, "Extra.cs")
  writeFileSync(file, `namespace X { public class Extra${p.i} { public void Run() {} } }\n`)
  changed.push(file)
}
await t("incremental refresh, 10 new files", () => idx.build())
utimesSync(victims[0], later, later)
await t("incremental refresh, 1 .csproj touched", () => idx.build())
await t("touch() 1 file after an agent write", () => idx.touch([changed[0]]))
idx.close()
idx = createIndex({ root, dbFile: db })
await t("reopen + refresh (new OpenCode session)", () => idx.build())
await t("repo_find_project 'file explorer'", () => idx.findProjects("file explorer"), 50)
await t("repo_find_symbol 'FileExplorerForm'", () => idx.findSymbols("FileExplorerForm"), 50)
await t("repo_find_symbol 'order validat'", () => idx.findSymbols("order validat"), 50)
await t("repo_find_symbol kind=wcf-contract 'Customers'", () => idx.findSymbols("Customers", { kind: "wcf-contract" }), 50)
await t("repo_project_graph Contoso.Core.FileSystem", () => idx.graph("Contoso.Core.FileSystem"), 50)
const look = await t("auto-lookup for a prompt (context hook)", () => navigatorLookup(idx, "najdi bug ve FileExplorer, nejde refresh"), 20)
const ov = await idx.overview()
const g = await idx.graph("Contoso.Core.FileSystem")
const size = [db, db + "-wal"].reduce((a, f) => a + (() => { try { return statSync(f).size } catch { return 0 } })(), 0)
console.log(`DB size: ${(size / 1024 / 1024).toFixed(2)} MB (${db})`)
console.log(`FileSystem: ${g.dependencies.length} direct deps, ${g.dependents.length} direct / ${g.allDependents.length} transitive dependents`)
const block = `${navigatorRules(ov)}\n${look}\n</monorepo-navigator>`
console.log(`<monorepo-navigator> block: ${block.length} chars (~${Math.round(block.length / 4)} tokens)\n`)
console.log(block)
idx.close()
