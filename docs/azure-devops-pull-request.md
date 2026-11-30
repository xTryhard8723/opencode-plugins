# Creating a pull request in Azure DevOps with a PAT

Instructions for a coding agent (for example OpenCode). Use them when the user asks you to open a pull request in Azure DevOps and a personal access token (PAT) is available.

## Rules

- Read the PAT from the environment variable `AZDO_PAT`. Never write it into a file, a command line, a commit, or your answer.
- Push the source branch first. The pull request can only be created for a branch that exists on the server.
- Create the pull request only when the user asked for it. Show the title, source branch and target branch, and do not change them without being asked.

## Endpoint

```
POST {base}/{project}/_apis/git/repositories/{repo}/pullrequests?api-version={version}
```

| Server | `{base}` | `api-version` |
| --- | --- | --- |
| Azure DevOps Services | `https://dev.azure.com/{org}` | `7.1` |
| Azure DevOps Server 2022.1 | `https://{server}/{collection}` (or `https://{server}/tfs/{collection}`) | `7.1` |
| Azure DevOps Server 2022 | same | `7.0` |
| Azure DevOps Server 2020 | same | `6.0` |
| Azure DevOps Server 2019 | same | `5.0` |

Get `{base}`, `{project}` and `{repo}` from `git remote get-url origin`. Encode spaces in the project or repository name as `%20`.

## Authentication

Send a Basic authorization header with an empty user name and the PAT as the password:

```
Authorization: Basic base64(":" + PAT)
```

It is not a Bearer token. The PAT needs the scope **Code (Read & write)** and must belong to the same organization as the repository.

If the server requires a client certificate at the TLS level, also pass the certificate with the request (in PowerShell: `-Certificate $cert`). The PAT header stays the same.

## Request body

```json
{
  "sourceRefName": "refs/heads/pkr/PROJ-123",
  "targetRefName": "refs/heads/main",
  "title": "PROJ-123 | short description of the change",
  "description": "What changed and why.",
  "isDraft": false
}
```

- Branch names need the full `refs/heads/` prefix.
- Optional: `reviewers` (a list of `{ "id": "<identity GUID>" }`, e-mail addresses do not work) and `workItemRefs` (a list of `{ "id": "<work item id>" }`).
- Branch convention: `pkr/<TICKET>` (or `feature/<ticket>`). Title convention: `TICKET | short description`, the same form as the commit message.

A successful call returns HTTP 201. The body contains `pullRequestId`. The web link is:

```
{base}/{project}/_git/{repo}/pullrequest/{pullRequestId}
```

## PowerShell example

```powershell
$pat  = $env:AZDO_PAT
$hdr  = @{
  Authorization = "Basic " + [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes(":$pat"))
  "X-TFS-FedAuthRedirect" = "Suppress"   # a bad PAT gives a clear 401 instead of an HTML sign-in page
}
$body = @{
  sourceRefName = "refs/heads/pkr/PROJ-123"
  targetRefName = "refs/heads/main"
  title         = "PROJ-123 | short description"
  description   = "What changed and why."
} | ConvertTo-Json
$url = "https://dev.azure.com/ORG/PROJECT/_apis/git/repositories/REPO/pullrequests?api-version=7.1"
$pr  = Invoke-RestMethod -Method Post -Uri $url -Headers $hdr `
        -ContentType "application/json; charset=utf-8" `
        -Body ([Text.Encoding]::UTF8.GetBytes($body))
"PR #$($pr.pullRequestId)"
```

## curl example

```bash
curl -sS -X POST "$BASE/$PROJECT/_apis/git/repositories/$REPO/pullrequests?api-version=7.1" \
  -u ":$AZDO_PAT" \
  -H "Content-Type: application/json" \
  -d '{"sourceRefName":"refs/heads/pkr/PROJ-123","targetRefName":"refs/heads/main","title":"PROJ-123 | short description"}'
```

## Troubleshooting

| Symptom | Likely cause and fix |
| --- | --- |
| HTTP 203 with an HTML sign-in page | The PAT is wrong, expired, or sent in the wrong format. Use `Basic` with `":" + PAT`. |
| HTTP 401 | The PAT is invalid, or it belongs to another organization. |
| HTTP 403 or `TF401027` | The PAT or user lacks permission: the scope must be Code (Read & write) and the user needs "Contribute to pull requests". |
| `TF401019` | The repository does not exist or the user cannot see it. Check the project and repository names. |
| HTTP 400 about the branch | The branch is not pushed, or the name lacks `refs/heads/`. |
| HTTP 409 or `TF401179` | A pull request for this source and target branch already exists. Report its link instead of creating another. |
| Version or `api-version` error | An on-premises server is older than 7.1. Use the table above. |
| TLS or certificate error | The server needs a client certificate, or a corporate proxy inspects TLS. Tell the user. |

If a call fails and none of these explains it, report the exact HTTP status and error text to the user. Do not guess or retry in a loop.

## Source

Microsoft Learn: Pull Requests - Create (Azure DevOps REST API) and Use personal access tokens. The error texts in the table come from community reports, not from Microsoft documentation, and were not tested against a real server.
