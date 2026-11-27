// Self-contained tests. Run with `bun test.mjs` (the runtime OpenCode 2 uses) or `node test.mjs` (Node 22+).
// No network. dotnet/python checks are exercised only when those tools are installed, and with fake binaries otherwise.
import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import { mkdtemp, writeFile, rm, mkdir, chmod } from "node:fs/promises"
import plugin, { checkJson, checkXml, stripJsonComments, checkScriptInProcess, createVerifier, readConfig, editedFiles, appendToResult, nearestProject, dotnetErrors, kindOf, resetPluginToggleCache } from "./auto-verify.js"

const runtime = typeof globalThis.Bun !== "undefined" ? `bun ${Bun.version}` : `node ${process.version}`
let passed = 0
const test = async (name, fn) => {
  try {
    await fn()
    passed++
    console.log(`ok   ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}\n`, error)
    process.exitCode = 1
  }
}

await test("JSON and JSONC", () => {
  assert.equal(checkJson('{"a": 1}').ok, true)
  const bad = checkJson('{\n  "a": 1,\n  "b": \n}')
  assert.equal(bad.ok, false)
  assert.match(bad.errors[0], /line \d+/)
  assert.equal(checkJson('{ // c\n "a": [1,2,], /* x */ "b": "http://x//y" }', { jsonc: true }).ok, true)
  assert.equal(checkJson('{ "a": 1, }').ok, false)
  assert.equal(stripJsonComments('{"u":"a//b"} // x').includes("a//b"), true)
  assert.equal(kindOf("tsconfig.json").jsonc, true)
  assert.equal(kindOf("package.json").jsonc, false)
})

await test("XML well-formedness (.csproj / .xaml / .config)", () => {
  assert.equal(checkXml('<?xml version="1.0"?>\n<!-- c --><Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><X>a &amp; b</X><![CDATA[ <x> ]]></PropertyGroup><ItemGroup><PackageReference Include="A" Version="1"/></ItemGroup></Project>').ok, true)
  const mism = checkXml("<Project>\n  <PropertyGroup>\n  </ItemGroup>\n</Project>")
  assert.equal(mism.ok, false)
  assert.match(mism.errors[0], /line 3.*<\/ItemGroup> does not match <PropertyGroup>/)
  assert.match(checkXml("<a>\n<b>").errors[0], /never closed/)
  assert.match(checkXml('<a x=1/>').errors[0], /quoted/)
  assert.match(checkXml('<a x="1" x="2"/>').errors[0], /duplicate/)
  assert.match(checkXml("<a>R&D</a>").errors[0], /&amp;/)
  assert.match(checkXml("<a/><b/>").errors[0], /more than one root/)
  assert.equal(checkXml('<!DOCTYPE html [ <!ENTITY x "y"> ]><Window xmlns:x="u"><Grid x:Name="g"/></Window>').ok, true)
})

await test("JS/TS syntax in-process on Bun (skipped on Node)", () => {
  const r = checkScriptInProcess("const a = <div>{x}</div>;", ".jsx")
  if (!globalThis.Bun) return assert.equal(r, undefined)
  assert.equal(r.ok, true)
  assert.equal(checkScriptInProcess("let x: number = 1", ".ts").ok, true)
  const bad = checkScriptInProcess("function (\n", ".js")
  assert.equal(bad.ok, false)
  assert.match(bad.errors[0], /line 1/)
})

await test("edited file paths from write/edit/patch inputs", () => {
  assert.deepEqual(editedFiles("write", { path: "a.json" }), ["a.json"])
  assert.deepEqual(editedFiles("edit", { filePath: "b.cs" }), ["b.cs"])
  assert.deepEqual(editedFiles("patch", { patchText: "*** Begin Patch\n*** Update File: src/x.ts\n@@\n*** Add File: y.json\n*** Delete File: z.js\n*** End Patch" }).sort(), ["src/x.ts", "y.json"])
  assert.deepEqual(editedFiles("apply_patch", { patch: "--- a/q.py\n+++ b/q.py\n@@" }), ["q.py"])
})

await test("result note appended for string, array and empty results", () => {
  assert.equal(appendToResult({ content: "Wrote" }, "N").content, "Wrote\n\nN")
  assert.deepEqual(appendToResult({ content: [{ type: "text", text: "x" }] }, "N").content.at(-1), { type: "text", text: "N" })
  assert.equal(appendToResult(undefined, "N").content, "N")
})

await test("dotnet: nearest .csproj and compact error lines", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "av-"))
  await mkdir(path.join(dir, "src", "App", "Deep", "Er"), { recursive: true })
  await writeFile(path.join(dir, "src", "App", "App.csproj"), "<Project/>")
  assert.equal(await nearestProject(path.join(dir, "src", "App", "Deep", "Er", "X.cs"), ".csproj", { stopAt: dir }), path.join(dir, "src", "App", "App.csproj"))
  assert.equal(await nearestProject(path.join(dir, "src", "Other.cs"), ".csproj", { stopAt: dir }), undefined)
  const out = `${dir}/src/App/X.cs(3,5): error CS1002: ; expected [${dir}/src/App/App.csproj]\n${dir}/src/App/X.cs(3,5): error CS1002: ; expected [${dir}/src/App/App.csproj]\nwarning CS0168: x\n`
  const { lines } = dotnetErrors(out, dir)
  assert.deepEqual(lines, ["src/App/X.cs(3,5): error CS1002: ; expected"])
  await rm(dir, { recursive: true, force: true })
})

await test("dotnet build via a fake dotnet on PATH: errors reported, cooldown, missing dotnet never fails", async () => {
  if (process.platform === "win32") return
  const dir = await mkdtemp(path.join(os.tmpdir(), "av-"))
  const bin = path.join(dir, "bin")
  await mkdir(bin)
  await mkdir(path.join(dir, "App"))
  await writeFile(path.join(dir, "App", "App.csproj"), "<Project/>")
  await writeFile(path.join(dir, "App", "X.cs"), "class X { }")
  await writeFile(path.join(dir, "args.txt"), "")
  await writeFile(path.join(bin, "dotnet"), `#!/bin/sh\necho "$@" >> "${dir}/args.txt"\nif grep -q BROKEN "${dir}/App/X.cs"; then echo "${dir}/App/X.cs(1,10): error CS1513: } expected [${dir}/App/App.csproj]"; exit 1; fi\nexit 0\n`)
  await chmod(path.join(bin, "dotnet"), 0o755)
  const oldPath = process.env.PATH
  process.env.PATH = `${bin}${path.delimiter}${oldPath}`
  try {
    const v = createVerifier({ root: () => dir, config: { ...readConfig({}, {}), dotnetCooldownMs: 60000 } })
    let r = await v.verify("App/X.cs")
    assert.equal(r.ok, true)
    const args = (await import("node:fs")).readFileSync(path.join(dir, "args.txt"), "utf8")
    assert.match(args, /build .*App\.csproj --no-restore --no-dependencies -v q -nologo/)
    r = await v.verify("App/X.cs")
    assert.match(r.skipped, /cooldown/)
    await writeFile(path.join(dir, "App", "X.cs"), "class X { BROKEN")
    r = await v.verify("App/X.cs", { force: true })
    assert.equal(r.ok, false)
    assert.match(v.report("App/X.cs", r), /✗ App\/X\.cs has build errors[\s\S]*App\/X\.cs\(1,10\): error CS1513/)
    const off = createVerifier({ root: () => dir, config: { ...readConfig({}, { OPENCODE_AUTOVERIFY_DOTNET: "off" }) } })
    assert.match((await off.verify("App/X.cs")).skipped, /off/)
  } finally {
    process.env.PATH = oldPath
  }
  await rm(dir, { recursive: true, force: true })
})

await test("plugin: write of broken JSON gets an error note, fixed JSON stays silent; tools; soft toggle", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "av-"))
  const stateFile = path.join(dir, "plugins-state.json")
  process.env.OPENCODE_PLUGINS_STATE = stateFile
  resetPluginToggleCache()
  const tools = []
  const hooks = {}
  await plugin.setup({
    options: {},
    location: { directory: dir },
    tool: { transform: async (fn) => fn({ add: (x) => tools.push(x) }), hook: async (n, fn) => (hooks["tool." + n] = fn) },
    session: { hook: async (n, fn) => (hooks["session." + n] = fn) },
  })
  try {
    assert.deepEqual(tools.map((t) => t.name).sort(), ["verify_file", "verify_status"])
    await writeFile(path.join(dir, "cfg.json"), '{ "a": 1,, }')
    const e = { tool: "write", sessionID: "s", id: "1", input: { path: "cfg.json" }, status: "completed", result: { content: "Wrote file" } }
    await hooks["tool.execute.after"](e)
    assert.match(e.result.content, /Wrote file\n\n\[auto-verify\] ✗ cfg\.json has json errors/)
    await writeFile(path.join(dir, "cfg.json"), '{ "a": 1 }')
    const e2 = { ...e, result: { content: "Wrote file" } }
    await hooks["tool.execute.after"](e2)
    assert.equal(e2.result.content, "Wrote file")
    await writeFile(path.join(dir, "app.config"), "<configuration><appSettings></configuration>")
    const e3 = { tool: "edit", input: { path: "app.config" }, status: "completed", result: { content: "Edited" } }
    await hooks["tool.execute.after"](e3)
    assert.match(e3.result.content, /✗ app\.config has xml errors/)
    // failed tool calls and other tools are ignored
    const e4 = { tool: "read", input: { path: "app.config" }, status: "completed", result: { content: "x" } }
    await hooks["tool.execute.after"](e4)
    assert.equal(e4.result.content, "x")
    // outside workspace skipped
    assert.match((await tools.find((t) => t.name === "verify_file").execute({ path: "cfg.json" })).content, /✓ cfg\.json/)
    assert.match((await tools.find((t) => t.name === "verify_status").execute({})).content, /failed 2/)
    // soft toggle
    await writeFile(stateFile, JSON.stringify({ version: 1, disabled: ["auto-verify"] }))
    const e5 = { ...e3, result: { content: "Edited" } }
    await hooks["tool.execute.after"](e5)
    assert.equal(e5.result.content, "Edited")
    const ctxEv = { tools: { verify_file: {}, verify_status: {}, read: {} } }
    await hooks["session.context"](ctxEv)
    assert.deepEqual(Object.keys(ctxEv.tools), ["read"])
    assert.match((await tools.find((t) => t.name === "verify_status").execute({})).content, /disabled in the plugin manager/)
  } finally {
    delete process.env.OPENCODE_PLUGINS_STATE
    resetPluginToggleCache()
    await rm(dir, { recursive: true, force: true })
  }
})

await test("python check (only when python is installed)", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "av-"))
  await writeFile(path.join(dir, "ok.py"), "def f():\n    return 1\n")
  await writeFile(path.join(dir, "bad.py"), "def f(:\n    return 1\n")
  const v = createVerifier({ root: () => dir })
  const ok = await v.verify("ok.py")
  if (ok.skipped) return console.log("     (python not installed, skipped)")
  assert.equal(ok.ok, true)
  const bad = await v.verify("bad.py")
  assert.equal(bad.ok, false)
  assert.match(bad.errors.join("\n"), /SyntaxError/)
  await rm(dir, { recursive: true, force: true })
})

await test("JS check outside Bun falls back to node --check (ESM too)", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "av-"))
  await writeFile(path.join(dir, "a.js"), "import x from 'y'\nexport const z = x\n")
  await writeFile(path.join(dir, "b.js"), "const = 1\n")
  const v = createVerifier({ root: () => dir })
  assert.equal((await v.verify("a.js")).ok, true)
  const b = await v.verify("b.js")
  assert.equal(b.ok, false)
  assert.equal(b.checker, globalThis.Bun ? "bun-transpiler" : "node --check")
  await rm(dir, { recursive: true, force: true })
})

console.log(`\n${passed} passed (${runtime})`)
