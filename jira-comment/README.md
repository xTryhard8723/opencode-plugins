# jira-comment

A short changelog comment on the Jira ticket, built from what the session actually did, so everyone on the ticket
can see what is done and how much is left. For **OpenCode 2.x**. It **never posts without your confirmation**.
No dependencies, no build step.

```text
/jira-comment PROJ-123 Waiting for review from the API team
```

```markdown
**Progress update · 2/4 done (50 %)**
Branch: `pkr/PROJ-123`

**Done**
- Find where orders are saved
- Add validation to OrderService.Save

**Not done / remaining**
- Write unit tests (in progress)
- Update the API docs

**Commits**
- `3f2a9c1` add order validation
- `8b41d07` fix saving of empty orders
Changes: 4 files changed, +120 / -30

**Notes**
- Waiting for review from the API team
```

Install the folder (three files) and restart OpenCode once:

```powershell
$dest = Join-Path $HOME ".config\opencode\plugins\jira-comment"
New-Item -ItemType Directory -Force -Path $dest | Out-Null
foreach ($f in "server.js","shared.js","tui.js") { Copy-Item "$env:TEMP\opencode-plugins\jira-comment\$f" $dest }
opencode service restart
```

```bash
mkdir -p ~/.config/opencode/plugins/jira-comment
cp /tmp/opencode-plugins/jira-comment/{server.js,shared.js,tui.js} ~/.config/opencode/plugins/jira-comment/
opencode service restart
```

## `/jira-comment [TICKET] [note]`

The only slash command (also `ctrl+p` → *Jira comment*).

1. It builds the draft from the open session. No model call is involved.
2. It shows the draft in a **preview dialog** with **Post** and **Cancel**. The dialog footer says where the comment
   will go and where the template file is.
3. Nothing is sent until you press **Post**.

Arguments:
- `TICKET` is optional. Without it, the key comes from the branch name (`pkr/PROJ-123`, `feature/proj-123-fix-login`).
  If the branch has none, it comes from the commit subjects (`PROJ-123 | short description`). If no key is found,
  the dialog asks for one.
- Anything after the ticket is added as a note.

What goes into the comment:

| section | source |
|---|---|
| **Done** | [todo-tracker](../todo-tracker/README.md) tasks of this session marked done. A session without a task list uses the commit subjects instead. |
| **Not done / remaining** | todo-tracker tasks that are pending or in progress |
| **Commits** | `git log <base>..HEAD` (the `PROJ-123 \| ` prefix is stripped; on a shared branch only this ticket's commits), plus `git diff --shortstat <base>...HEAD`. The base is the first of `origin/HEAD`, `origin/main`, `origin/master`, `origin/develop`, `main`, `master`, `develop` that exists; override it with `OPENCODE_JIRA_BASE`. |
| **Notes** | your note, cancelled tasks ("Dropped: …"), TODO/FIXME left in code, and uncommitted changes |

Empty sections are left out. Git runs with `execFile` (no shell), so it works the same with `git.exe` on Windows.

## How it posts (and why)

Checked in the `@opencode/cli` 2.4.2 types and binary:

- **A plugin cannot call an MCP tool directly.** `ctx.mcp` only offers `list()` and a config transform.
- OpenCode does register MCP tools as ordinary tools, so `ctx.tool.list()` returns them with an `execute()`. But every
  Jira MCP server names its tool differently and expects different input:
  - `jira_add_comment {issue_key, comment}`
  - `addCommentToJiraIssue {cloudId, issueIdOrKey, commentBody}`
  - …and so on.

  Calling another tool's `execute` from a plugin is also undocumented. So the plugin does not guess.

What it does instead:

1. **Jira MCP (default when a Jira MCP server or tool is connected).** After you press *Post*, the session gets a
   prompt that tells the agent to post that **exact** approved text with **your** Jira MCP tool. The agent already
   knows that tool's schema. The prompt says the text is approved, must not be changed, and must not be asked about
   again.
2. **REST fallback.** If the MCP tool is missing or fails, the agent calls `jira_comment {approval_id}`. The plugin
   then posts the same approved text itself through the Jira REST API. When REST is configured and no Jira MCP server
   is connected, `/jira-comment` posts over REST directly and a toast shows the link.

REST settings (environment variables):

| variable | meaning |
|---|---|
| `JIRA_BASE_URL` | e.g. `https://yourcompany.atlassian.net` or `https://jira.yourcompany.com` |
| `JIRA_API_TOKEN` | Cloud: API token. Server/Data Center: personal access token (sent as `Bearer`). |
| `JIRA_EMAIL` | Cloud: your Atlassian e-mail (Basic auth). Server/DC: set it (or `JIRA_USERNAME`) only for Basic `user:password`. |
| `JIRA_API_VERSION` | `3` or `2`. Default: `3` for `*.atlassian.net` (body in Atlassian Document Format), otherwise `2` (body in wiki markup). |
| `OPENCODE_JIRA_TRANSPORT` | `auto` (default), `mcp` or `rest` |

On Windows, set them once for your user, for example `[Environment]::SetEnvironmentVariable("JIRA_BASE_URL","https://yourcompany.atlassian.net","User")`,
then restart OpenCode. Errors are reported exactly: `HTTP 401` (with a hint to check the token), `HTTP 404`
(unknown issue or no permission), timeouts after 20 s, and network errors.

## Confirmation, always

- **`/jira-comment`:** the preview dialog. *Post* writes a one-shot approval to
  `~/.local/share/opencode/jira-comment/approvals/`. It holds the ticket and the exact text, is valid for 30 minutes,
  and is deleted after it is used for a REST post.
- **Tool `jira_comment`** (for the agent, or for you through the agent):
  - `action: "preview"` (the default) only returns the draft.
  - `action: "post"` without an approval asks you through OpenCode's permission prompt, using the permission
    `jira_comment.post` with the comment text in the prompt.
  - This plugin's permission `evaluate` hook **forces "ask"** for that permission, even if your rules (or `--auto`)
    would allow everything. A deny rule still wins.
  - If you reject the prompt, nothing is posted.
  - The tool also accepts extra `done` / `remaining` / `notes` items, so the agent can add what it knows.
  - If this OpenCode build has no `ctx.permission.assert`, the tool refuses to post and points you to `/jira-comment`.

Posted comments are logged to `~/.local/share/opencode/jira-comment/posted.jsonl` (ticket, link, time).
`OPENCODE_JIRA_DIR` moves that folder. The todo-tracker folder follows the same rules as todo-tracker:
`OPENCODE_TODO_DIR` / `XDG_DATA_HOME`.

## Template

The layout comes from `~/.config/opencode/jira-comment-template.md` (Windows: `%USERPROFILE%\.config\opencode\jira-comment-template.md`;
`OPENCODE_JIRA_TEMPLATE` points elsewhere). If the file is missing, the built-in layout above is used. The preview
dialog shows the path in its footer.

- Write the template in Markdown (`**bold**`, `` `code` ``, `- ` bullets, `### ` headings). It is converted to ADF
  for Cloud and to wiki markup for Server/DC.
- Placeholders: `{{ticket}}`, `{{branch}}`, `{{branch_line}}`, `{{progress}}`, `{{progress_suffix}}`, `{{done}}`,
  `{{remaining}}`, `{{commits}}`, `{{changes}}`, `{{changes_line}}`, `{{notes}}`, `{{date}}`.
- A paragraph that is only a `**Heading**` and ends up with nothing under it is dropped.

```markdown
**{{ticket}} · {{progress}}**

**Hotovo**
{{done}}

**Zbývá**
{{remaining}}

**Notes**
{{notes}}
```

Switch the plugin on or off live with `/pm` (soft toggle). Tests: `bun jira-comment/test.mjs` or
`node jira-comment/test.mjs`. They use a temporary git repository and a mocked Jira HTTP API, and need no network.

## Not verified yet

- **Real Jira:** no comment has been posted to a real Jira Cloud or Server/DC instance. The REST calls, the ADF body
  and the wiki markup are tested against a mock only.
- **Real Jira MCP:** the hand-off to the agent and its use of your MCP tool were not run.
- **The real TUI and Windows:**
  - The plugin loads in `@opencode/cli` 2.4.2 on Linux (`"status": "active"`, `server` + `tui`).
  - The dialog, the forced permission prompt and its message, and `git.exe` on Windows were not exercised.
