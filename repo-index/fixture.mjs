// Synthetic .NET solution generator for tests and benchmarks (no dependencies).
// makeSolution(dir, { projects: 168, filesPerProject: 15 }) writes a WinForms + WCF style solution:
// Core.* libraries, Services.* (WCF contracts + implementations), UI.* (WinForms), *.Tests projects,
// layered ProjectReference graph, one .sln listing every project.
import path from "node:path"
import { mkdirSync, writeFileSync } from "node:fs"

const guid = (n) => `{${String(n).padStart(8, "0")}-0000-4000-8000-${String(n).padStart(12, "0")}}`

export function makeSolution(root, { projects = 168, filesPerProject = 15, name = "Contoso" } = {}) {
  mkdirSync(root, { recursive: true })
  const list = []
  for (let i = 0; i < projects; i++) {
    const layer = i < projects * 0.25 ? "Core" : i < projects * 0.55 ? "Services" : i < projects * 0.85 ? "UI" : "Tests"
    const pname = layer === "Tests" ? `${name}.Feature${i}.Tests` : `${name}.${layer}.Module${i}`
    list.push({ i, layer, name: pname, dir: `src/${layer}/${pname}` })
  }
  // domain-flavoured names for a few projects so prompts can hit them
  const special = { 3: "FileSystem", 5: "Orders", 7: "Billing", [Math.floor(projects * 0.4)]: "Customers", [Math.floor(projects * 0.6)]: "FileExplorer" }
  for (const [i, n] of Object.entries(special)) if (list[i]) {
    list[i].name = `${name}.${list[i].layer}.${n}`
    list[i].dir = `src/${list[i].layer}/${list[i].name}`
  }
  const refsOf = (p) => {
    const refs = new Set()
    const pick = (from, to, k) => {
      for (let j = 0; j < k; j++) {
        const t = from + ((p.i * 7 + j * 13) % Math.max(1, to - from))
        if (t !== p.i && t < p.i && list[t]) refs.add(t)
      }
    }
    const core = Math.floor(projects * 0.25), svc = Math.floor(projects * 0.55), ui = Math.floor(projects * 0.85)
    if (p.layer === "Core") pick(0, Math.max(1, p.i), 2)
    if (p.layer === "Services") pick(0, core, 3)
    if (p.layer === "UI") { pick(0, core, 2); pick(core, svc, 2) }
    if (p.layer === "Tests") pick(core, ui, 2)
    if (p.layer === "UI" && list[3] && p.i % 4 === 0) refs.add(3) // FileSystem is shared by many UI modules
    return [...refs]
  }
  let sln = "Microsoft Visual Studio Solution File, Format Version 12.00\n# Visual Studio Version 17\n"
  let files = 0
  for (const p of list) {
    mkdirSync(path.join(root, p.dir), { recursive: true })
    const refs = refsOf(p).map((t) => `    <ProjectReference Include="..\\..\\${list[t].layer}\\${list[t].name}\\${list[t].name}.csproj" />`).join("\n")
    const winforms = p.layer === "UI"
    const csproj = `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>${winforms ? "net8.0-windows" : "net8.0"}</TargetFramework>
    <OutputType>${winforms ? "WinExe" : "Library"}</OutputType>${winforms ? "\n    <UseWindowsForms>true</UseWindowsForms>" : ""}
  </PropertyGroup>
  <ItemGroup>
${refs}
  </ItemGroup>${p.layer === "Services" ? '\n  <ItemGroup>\n    <PackageReference Include="System.ServiceModel.Primitives" Version="8.0.0" />\n  </ItemGroup>' : ""}${p.layer === "Tests" ? '\n  <ItemGroup>\n    <PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.0.0" />\n    <PackageReference Include="xunit" Version="2.9.0" />\n  </ItemGroup>' : ""}
</Project>
`
    writeFileSync(path.join(root, p.dir, `${p.name}.csproj`), csproj)
    sln += `Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "${p.name}", "${p.dir.replace(/\//g, "\\")}\\${p.name}.csproj", "${guid(p.i + 1)}"\nEndProject\n`
    const short = p.name.split(".").pop()
    for (let f = 0; f < filesPerProject; f++) {
      let body
      const ns = p.name
      if (p.layer === "Services" && f === 0) {
        body = `using System.ServiceModel;\nusing System.Threading.Tasks;\n\nnamespace ${ns}\n{\n    [ServiceContract]\n    public interface I${short}Service\n    {\n        [OperationContract]\n        Task<string> Get${short}Async(int id);\n\n        [OperationContract(IsOneWay = true)]\n        void Submit${short}(string payload);\n    }\n}\n`
      } else if (p.layer === "Services" && f === 1) {
        body = `using System.ServiceModel;\nusing System.Threading.Tasks;\n\nnamespace ${ns}\n{\n    [ServiceBehavior(InstanceContextMode = InstanceContextMode.PerCall)]\n    public class ${short}Service : I${short}Service\n    {\n        public Task<string> Get${short}Async(int id) => Task.FromResult(id.ToString());\n        public void Submit${short}(string payload) { }\n    }\n}\n`
      } else if (p.layer === "UI" && f === 0) {
        body = `using System;\nusing System.Windows.Forms;\n\nnamespace ${ns}\n{\n    public partial class ${short}Form : Form\n    {\n        public ${short}Form()\n        {\n            InitializeComponent();\n        }\n\n        private void OnLoad(object sender, EventArgs e) { }\n\n        public void RefreshView(bool force) { }\n    }\n}\n`
      } else if (p.layer === "UI" && f === 1) {
        body = `using System.Windows.Forms;\n\nnamespace ${ns}.Controls\n{\n    public partial class ${short}Panel : UserControl\n    {\n        public void Bind(object model) { }\n    }\n}\n`
      } else if (p.layer === "UI" && f === 2) {
        body = `namespace ${ns}\n{\n    partial class ${short}Form\n    {\n        private void InitializeComponent() { }\n    }\n}\n`
        writeFileSync(path.join(root, p.dir, `${short}Form.Designer.cs`), body)
        files++
        continue
      } else {
        const kind = ["class", "record", "interface", "enum", "struct"][f % 5]
        const tname = kind === "interface" ? `I${short}Part${f}` : `${short}Part${f}${kind === "record" ? "Dto" : ""}`
        const members = kind === "enum" ? "        None,\n        Active,\n        Archived" : kind === "interface" ? `        void Execute${f}();` : `        public int Id { get; set; }\n\n        public string Describe${f}(int depth)\n        {\n            return $"${tname} {depth}";\n        }\n\n        internal static ${tname === "x" ? "int" : "bool"} Validate${short}${f}(string value) => !string.IsNullOrEmpty(value);`
        body = `using System;\nusing System.Collections.Generic;\n\nnamespace ${ns}.Domain\n{\n    /// <summary>Synthetic type ${f} of ${p.name}.</summary>\n    public ${kind === "record" ? "record" : kind} ${tname}${kind === "record" ? "(int Key)" : ""}\n    {\n${members}\n    }\n}\n`
        if (p.name.endsWith("Orders") && f === 5) body = body.replace(`${tname}`, `OrderValidator`).replace(/Validate\w+\(/, "ValidateOrder(")
      }
      const fname = (body.match(/(?:class|interface|record|struct|enum) (\w+)/) || [, `File${f}`])[1]
      writeFileSync(path.join(root, p.dir, `${fname}.cs`), body)
      files++
    }
  }
  sln += "Global\nEndGlobal\n"
  writeFileSync(path.join(root, `${name}.sln`), sln)
  return { projects: list.length, files, list }
}
