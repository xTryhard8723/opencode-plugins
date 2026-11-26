// Tests for repo-index (bun test.mjs | node test.mjs). No dependencies.
import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import { mkdtemp, writeFile, rm, mkdir, utimes } from "node:fs/promises"
import { writeFileSync } from "node:fs"
import { makeSolution } from "./fixture.mjs"
import plugin, { createIndex, parseProject, parseSolution, extractSymbols, tokenize, searchTerms, navigatorLookup, defineTools, settings, dbPathFor, lastUserText, resetPluginToggleCache } from "./repo-index.js"

const runtime = typeof Bun !== "undefined" ? `bun ${Bun.version}` : `node ${process.version}`
let passed = 0
async function test(name, fn) {
  try {
    await fn()
    passed++
    console.log(`ok   ${name}`)
  } catch (error) {
    process.exitCode = 1
    console.log(`FAIL ${name}\n`, error)
  }
}

const tmp = await mkdtemp(path.join(os.tmpdir(), "oc-repo-index-"))
const big = path.join(tmp, "big")
makeSolution(big, { projects: 40, filesPerProject: 6 })
const index = createIndex({ root: big, dbFile: path.join(tmp, "db", "big.sqlite") })
const tools = defineTools(() => index)
const run = async (name, input) => (await tools.find((t) => t.name === name).execute(input, { sessionID: "s" })).content

await test("parsers: SDK + legacy csproj, package.json, Cargo.toml, pyproject, sln and slnx", () => {
  const sdk = parseProject("src/App/App.csproj", `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0-windows</TargetFramework><OutputType>WinExe</OutputType><UseWindowsForms>true</UseWindowsForms><AssemblyName>Contoso.App</AssemblyName></PropertyGroup><ItemGroup><ProjectReference Include="..\\Core\\Core.csproj" /><PackageReference Include="System.ServiceModel.Http" Version="8.0.0" /></ItemGroup></Project>`, "dotnet")
  assert.equal(sdk.name, "Contoso.App")
  assert.equal(sdk.output, "WinExe")
  assert.deepEqual(sdk.refs, ["src/Core/Core.csproj"])
  assert.ok(["sdk", "winforms", "wcf"].every((t) => sdk.tags.includes(t)), String(sdk.tags))
  const legacy = parseProject("Legacy/Legacy.csproj", `<?xml version="1.0"?><Project ToolsVersion="15.0" xmlns="http://schemas.microsoft.com/developer/msbuild/2003"><PropertyGroup><TargetFrameworkVersion>v4.8</TargetFrameworkVersion><OutputType>Library</OutputType></PropertyGroup><ItemGroup><Reference Include="System.ServiceModel" /><Compile Include="Form1.cs"><SubType>Form</SubType></Compile></ItemGroup></Project>`, "dotnet")
  assert.ok(["legacy", "wcf"].every((t) => legacy.tags.includes(t)), String(legacy.tags))
  assert.equal(legacy.framework, "v4.8")
  const node = parseProject("packages/web/package.json", JSON.stringify({ name: "@acme/web", dependencies: { "@acme/core": "workspace:*" } }), "node")
  assert.equal(node.name, "@acme/web")
  assert.deepEqual(node.refs, ["@acme/core"])
  const rust = parseProject("crates/cli/Cargo.toml", `[package]\nname = "acme-cli"\n\n[dependencies]\nacme-core = { path = "../core" }\n`, "rust")
  assert.equal(rust.name, "acme-cli")
  assert.deepEqual(rust.refs, ["crates/core/Cargo.toml"])
  const py = parseProject("svc/pyproject.toml", `[project]\nname = "acme-svc"\n`, "python")
  assert.equal(py.name, "acme-svc")
  const sln = parseSolution("All.sln", `Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "App", "src\\App\\App.csproj", "{1}"\nEndProject\nProject("{2150E333-8FDC-42A3-9474-1A3956D46DE8}") = "Folder", "Folder", "{2}"\nEndProject\n`)
  assert.deepEqual(sln, ["src/App/App.csproj"])
  assert.deepEqual(parseSolution("All.slnx", `<Solution><Folder Name="/src/"><Project Path="src/App/App.csproj" /></Folder></Solution>`), ["src/App/App.csproj"])
})

await test("symbols: WCF contracts/operations, services, data contracts, forms, user controls, methods; Designer files skipped", () => {
  const syms = extractSymbols("Svc/IOrders.cs", `namespace Acme.Svc {
  [ServiceContract(Namespace = "urn:acme")]
  public interface IOrderService {
    [OperationContract]
    Task<Order> GetOrderAsync(int id);
  }
  [ServiceBehavior]
  public class OrderService : IOrderService { public Task<Order> GetOrderAsync(int id) => null; }
  [DataContract] public class Order { [DataMember] public int Id { get; set; } }
  public partial class MainForm : Form
  {
    private void RefreshTree(bool force) { }
  }
  public partial class TreePanel : UserControl { }
}`, "cs")
  const kinds = Object.fromEntries(syms.map((s) => [s.name, s.kind]))
  assert.equal(kinds.IOrderService, "wcf-contract")
  assert.equal(kinds.GetOrderAsync, "wcf-operation")
  assert.equal(kinds.OrderService, "wcf-service")
  assert.equal(kinds.Order, "data-contract")
  assert.equal(kinds.MainForm, "form")
  assert.equal(kinds.TreePanel, "usercontrol")
  assert.equal(kinds.RefreshTree, "method")
  assert.equal(extractSymbols("UI/MainForm.Designer.cs", "partial class MainForm { void InitializeComponent() {} }", "cs").length, 0)
  assert.ok(extractSymbols("web/a.ts", "export function loadOrders() {}\nexport class OrderStore {}", "ts").some((s) => s.name === "OrderStore"))
  assert.equal(tokenize("FileExplorerForm"), "file explorer form fileexplorerform")
})

await test("build: full index of a synthetic WinForms/WCF solution, then incremental no-op", async () => {
  const first = await index.build()
  assert.equal(first.projects, 40)
  assert.equal(first.solutions, 1)
  assert.ok(first.symbols > 100 && first.edges > 50, JSON.stringify(first))
  const again = await index.build()
  assert.equal(again.changed, 0)
  assert.equal(again.symbolsAdded, 0)
})

await test("tools: find project, find symbol (exact, fuzzy, kind filter), project graph with reverse dependents", async () => {
  assert.match(await run("repo_find_project", { query: "file explorer" }), /Contoso\.UI\.FileExplorer/)
  const exact = await run("repo_find_symbol", { query: "OrderValidator" })
  assert.match(exact, /OrderValidator[\s\S]*Contoso\.Core\.Orders/)
  assert.match(await run("repo_find_symbol", { query: "order validat" }), /OrderValidator/)
  assert.match(await run("repo_find_symbol", { query: "Customers", kind: "wcf-contract" }), /ICustomersService/)
  assert.match(await run("repo_find_symbol", { query: "FileExplorer", kind: "form" }), /FileExplorerForm/)
  const graph = await run("repo_project_graph", { project: "FileSystem" })
  assert.match(graph, /Depends on \(direct \d+\)/)
  assert.match(graph, /Used by \(direct \d+\):[^\n]*Contoso\.UI\.FileExplorer/)
  assert.match(graph, /\(test\)/)
  assert.match(await run("repo_project_graph", { project: "NoSuchThing" }), /No project matches|not found/i)
})

await test("incremental: new file, edited project file, deleted file, touch() after an agent write", async () => {
  const dir = path.join(big, "src", "UI", "Contoso.UI.FileExplorer")
  await writeFile(path.join(dir, "TreeRefresher.cs"), "namespace X\n{\n    public class TreeRefresher\n    {\n        public void Run() { }\n    }\n}\n")
  const r1 = await index.build()
  assert.equal(r1.changed, 1)
  assert.match(await run("repo_find_symbol", { query: "TreeRefresher" }), /TreeRefresher\.cs/)
  await writeFile(path.join(dir, "QuickFix.cs"), "namespace X\n{\n    public class QuickFixer\n    {\n    }\n}\n")
  await index.touch([path.join(dir, "QuickFix.cs")]) // what the execute.after hook does for write/edit
  assert.match(await run("repo_find_symbol", { query: "QuickFixer" }), /QuickFix\.cs/)
  const proj = path.join(dir, "Contoso.UI.FileExplorer.csproj")
  const text = (await import("node:fs")).readFileSync(proj, "utf8").replace("</ItemGroup>", '    <ProjectReference Include="..\\..\\Core\\Contoso.Core.Orders\\Contoso.Core.Orders.csproj" />\n  </ItemGroup>')
  await writeFile(proj, text)
  const future = new Date(Date.now() + 5000)
  await utimes(proj, future, future)
  await index.build()
  assert.match(await run("repo_project_graph", { project: "Contoso.Core.Orders" }), /Used by \(direct \d+\):[^\n]*Contoso\.UI\.FileExplorer/)
  await rm(path.join(dir, "TreeRefresher.cs"))
  const r3 = await index.build()
  assert.equal(r3.removed, 1)
  assert.match(await run("repo_find_symbol", { query: "TreeRefresher" }), /No symbol/)
})

await test("auto-lookup: Czech/English prompt -> relevant projects, symbols and files within budget", async () => {
  assert.deepEqual(searchTerms("najdi bug ve FileExplorer, refresh stromu nefunguje"), ["fileexplorer", "refresh", "stromu"])
  assert.deepEqual(searchTerms("why does IOrderService.GetOrderAsync time out?").slice(0, 2), ["iorderservice", "getorderasync"])
  const text = await navigatorLookup(index, "najdi bug ve FileExplorer, refresh stromu nefunguje")
  assert.match(text, /Projects:\n- Contoso\.UI\.FileExplorer/)
  assert.match(text, /FileExplorerForm\.RefreshView/)
  assert.ok(text.length <= 1300, `length ${text.length}`)
  assert.equal(await navigatorLookup(index, "thanks!"), "")
})

function fakeContext(dir, options = {}) {
  const tools = new Map()
  const hooks = {}
  const ctx = {
    options,
    location: { directory: dir, project: { id: "p", directory: dir, canonical: dir } },
    tool: {
      transform: async (cb) => (cb({ add: (t) => tools.set(t.name, t) }), { dispose: async () => {} }),
      hook: async (name, cb) => ((hooks["tool." + name] = cb), { dispose: async () => {} }),
    },
    session: { hook: async (name, cb) => ((hooks["session." + name] = cb), { dispose: async () => {} }) },
  }
  return { ctx, tools, hooks }
}
const request = (prompt, tools = {}) => ({ sessionID: "s1", system: [], messages: [{ role: "user", content: [{ type: "text", text: prompt }] }], tools })

await test("plugin: navigator starts by itself on a large repo, with a lookup for the prompt", async () => {
  const P = fakeContext(big, { dir: path.join(tmp, "db") })
  const dispose = await plugin.setup(P.ctx)
  assert.equal(plugin.id, "repo-index")
  assert.deepEqual([...P.tools.keys()].sort(), ["repo_find_project", "repo_find_symbol", "repo_index_build", "repo_project_graph"])
  assert.ok([...P.tools.values()].every((t) => t.options?.codemode === false))
  await P.hooks["session.prompt"]({ sessionID: "s1", prompt: { text: "najdi bug ve FileExplorer, refresh stromu nefunguje" } })
  const e = request("ignored: prompt hook wins")
  await P.hooks["session.context"](e)
  assert.equal(e.system.length, 1)
  assert.match(e.system[0].text, /^<monorepo-navigator projects="40"[\s\S]*40 projects[\s\S]*Contoso\.UI\.FileExplorer[\s\S]*<\/monorepo-navigator>$/)
  // a write by the agent is indexed immediately (execute.after -> touch)
  await writeFile(path.join(big, "src", "UI", "Contoso.UI.FileExplorer", "AfterWrite.cs"), "public class AfterWriteWorker\n{\n}\n")
  await P.hooks["tool.execute.after"]({ sessionID: "s1", tool: "write", status: "completed", input: { filePath: "src/UI/Contoso.UI.FileExplorer/AfterWrite.cs" } })
  assert.match((await P.tools.get("repo_find_symbol").execute({ query: "AfterWriteWorker" }, {})).content, /AfterWrite\.cs/)
  await dispose?.()
})

await test("plugin: tiny repo stays silent; tools still work manually", async () => {
  const tiny = path.join(tmp, "tiny")
  await mkdir(tiny, { recursive: true })
  await writeFile(path.join(tiny, "App.csproj"), `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>`)
  await writeFile(path.join(tiny, "FileExplorer.cs"), "public class FileExplorer\n{\n    public void RefreshTree()\n    {\n    }\n}\n")
  const P = fakeContext(tiny, { dir: path.join(tmp, "db") })
  const dispose = await plugin.setup(P.ctx)
  const e = request("najdi bug ve FileExplorer")
  await P.hooks["session.prompt"]({ sessionID: "s1", prompt: { text: "najdi bug ve FileExplorer" } })
  await P.hooks["session.context"](e)
  assert.equal(e.system.length, 0)
  assert.match((await P.tools.get("repo_find_symbol").execute({ query: "RefreshTree" }, {})).content, /FileExplorer\.cs/)
  await dispose?.()
})

await test("plugin manager soft toggle: disabled = no navigator, tools hidden and refusing; back on instantly", async () => {
  const stateFile = path.join(tmp, "plugins-state.json")
  process.env.OPENCODE_PLUGINS_STATE = stateFile
  resetPluginToggleCache()
  try {
    writeFileSync(stateFile, JSON.stringify({ version: 1, disabled: ["repo-index"] }))
    const P = fakeContext(big, { dir: path.join(tmp, "db") })
    const dispose = await plugin.setup(P.ctx)
    const e = request("FileExplorer refresh", { repo_find_symbol: {}, repo_index_build: {}, read: {} })
    await P.hooks["session.context"](e)
    assert.equal(e.system.length, 0)
    assert.deepEqual(Object.keys(e.tools), ["read"])
    assert.match((await P.tools.get("repo_find_project").execute({ query: "x" }, {})).content, /disabled in the plugin manager/)
    writeFileSync(stateFile, JSON.stringify({ version: 1, disabled: [] }))
    const e2 = request("FileExplorer refresh")
    await P.hooks["session.context"](e2)
    assert.match(e2.system[0].text, /<monorepo-navigator /)
    await dispose?.()
  } finally {
    delete process.env.OPENCODE_PLUGINS_STATE
    resetPluginToggleCache()
  }
})

await test("settings, cache path outside the repo, message helpers", () => {
  assert.deepEqual(settings({}, {}), { auto: true, threshold: 10, maxFiles: 300000, waitMs: 4000, refreshMs: 15000, dir: "" })
  assert.equal(settings({}, { OPENCODE_REPO_INDEX_AUTO: "off", OPENCODE_REPO_INDEX_THRESHOLD: "50" }).auto, false)
  assert.equal(settings({}, { OPENCODE_REPO_INDEX_THRESHOLD: "50" }).threshold, 50)
  const db = dbPathFor("/work/big-repo", "", { XDG_CACHE_HOME: "/c" })
  assert.match(db, /^\/c\/opencode\/repo-index\/big-repo-[0-9a-f]{16}\.sqlite$/)
  assert.equal(lastUserText([{ role: "user", content: "a" }, { role: "assistant", content: "b" }]), "a")
})

index.close()
await rm(tmp, { recursive: true, force: true }).catch(() => {})
console.log(`\n${passed} tests passed on ${runtime}${process.exitCode ? ", some FAILED" : ""}`)
