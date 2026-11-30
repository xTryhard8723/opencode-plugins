#Requires -Version 5.1
<#
.SYNOPSIS
    Installs OpenCode plugins from this package without overwriting existing files.

.DESCRIPTION
    Copies missing single-file plugins into <TargetRoot>\plugins\<name>.js and
    folder plugins (manager, notify, todo-tracker, stash-session, session-finder) into <TargetRoot>\plugins\<folder>\
    with runtime files only. Any file or folder that already exists is left
    completely untouched (including local edits and custom plugins).

    Compatible with Windows PowerShell 5.1 and PowerShell 7+.

.PARAMETER TargetRoot
    OpenCode config root. Default: $HOME/.config/opencode
    For a single project, pass the project's .opencode folder.

.PARAMETER DryRun
    Show what would be installed without writing any files.

.EXAMPLE
    .\install.ps1

.EXAMPLE
    .\install.ps1 -DryRun

.EXAMPLE
    .\install.ps1 -TargetRoot "C:\Users\Patrick\.config\opencode"

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\install.ps1
#>
[CmdletBinding()]
param(
    [string]$TargetRoot = "",
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

if ([string]::IsNullOrWhiteSpace($TargetRoot)) {
    $TargetRoot = Join-Path (Join-Path $HOME ".config") "opencode"
}

$PackageRoot = $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($PackageRoot)) {
    $PackageRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
}
$PackageRoot = (Resolve-Path -LiteralPath $PackageRoot).Path

if (-not [System.IO.Path]::IsPathRooted($TargetRoot)) {
    $TargetRoot = Join-Path (Get-Location).Path $TargetRoot
}
$TargetRoot = [System.IO.Path]::GetFullPath($TargetRoot)

$PluginsDest = Join-Path $TargetRoot "plugins"

$script:Added = 0
$script:Skipped = 0

function Write-Added {
    param([string]$Message)
    Write-Host ("[ADDED] {0}" -f $Message) -ForegroundColor Green
    $script:Added += 1
}

function Write-Skipped {
    param([string]$Message)
    Write-Host ("[SKIP]  {0}" -f $Message) -ForegroundColor Yellow
    $script:Skipped += 1
}

function Ensure-Directory {
    param([string]$Path)
    if ($DryRun) { return }
    if (-not (Test-Path -LiteralPath $Path)) {
        New-Item -ItemType Directory -Path $Path -Force | Out-Null
    }
}

# Single-file plugins: <package>/<name>/<name>.js  ->  plugins/<name>.js
$SingleFilePlugins = @(
    "memory",
    "speed",
    "guard",
    "pulse",
    "repo-index",
    "auto-verify"
)

# Folder plugins: copy only the runtime files, never tests or README.
$FolderPlugins = @(
    @{ Name = "manager";      Files = @("server.js", "shared.js", "tui.js") },
    @{ Name = "notify";       Files = @("server.js", "shared.js", "tui.js") },
    @{ Name = "todo-tracker"; Files = @("server.js", "shared.js", "tui.js", "panel.jsx") },
    @{ Name = "stash-session"; Files = @("server.js", "shared.js", "tui.js") },
    @{ Name = "session-finder"; Files = @("server.js", "shared.js", "tui.js") },
    @{ Name = "jira-comment"; Files = @("server.js", "shared.js", "tui.js") }
)

Write-Host ""
Write-Host "OpenCode plugins installer" -ForegroundColor Cyan
Write-Host ("Package:  {0}" -f $PackageRoot)
Write-Host ("Target:   {0}" -f $TargetRoot)
if ($DryRun) {
    Write-Host "Mode:     dry-run (no files will be written)" -ForegroundColor Cyan
}
else {
    Write-Host "Mode:     install (existing files are never overwritten)"
}
Write-Host ""

# Validate the package layout up front so a broken ZIP fails clearly.
foreach ($name in $SingleFilePlugins) {
    $src = Join-Path (Join-Path $PackageRoot $name) ($name + ".js")
    if (-not (Test-Path -LiteralPath $src)) {
        throw ("Package is missing expected plugin file: {0}/{0}.js" -f $name)
    }
}
foreach ($folder in $FolderPlugins) {
    foreach ($file in $folder.Files) {
        $src = Join-Path (Join-Path $PackageRoot $folder.Name) $file
        if (-not (Test-Path -LiteralPath $src)) {
            throw ("Package is missing expected plugin file: {0}/{1}" -f $folder.Name, $file)
        }
    }
}

# --- Single-file plugins ---
foreach ($name in $SingleFilePlugins) {
    $src = Join-Path (Join-Path $PackageRoot $name) ($name + ".js")
    $dest = Join-Path $PluginsDest ($name + ".js")
    if (Test-Path -LiteralPath $dest) {
        Write-Skipped ("plugin: {0}.js (already exists)" -f $name)
        continue
    }
    if (-not $DryRun) {
        Ensure-Directory -Path $PluginsDest
        Copy-Item -LiteralPath $src -Destination $dest
    }
    Write-Added ("plugin: {0}.js" -f $name)
}

# --- Folder plugins ---
# If plugins\<folder> already exists, skip the whole folder (never touch
# any file inside it -- local edits stay intact, even on a partial install).
foreach ($folder in $FolderPlugins) {
    $srcDir = Join-Path $PackageRoot $folder.Name
    $destDir = Join-Path $PluginsDest $folder.Name
    if (Test-Path -LiteralPath $destDir) {
        Write-Skipped ("plugin folder: {0}\ (already exists)" -f $folder.Name)
        continue
    }
    if (-not $DryRun) {
        Ensure-Directory -Path $PluginsDest
        New-Item -ItemType Directory -Path $destDir -Force | Out-Null
        foreach ($file in $folder.Files) {
            $src = Join-Path $srcDir $file
            Copy-Item -LiteralPath $src -Destination (Join-Path $destDir $file)
        }
    }
    Write-Added ("plugin folder: {0}\" -f $folder.Name)
}

Write-Host ""
Write-Host ("Added: {0}, Skipped (already existed): {1}" -f $script:Added, $script:Skipped) -ForegroundColor Cyan
if ($DryRun) {
    Write-Host "(dry run: no files were written)"
}
elseif ($script:Added -gt 0) {
    Write-Host "Restart OpenCode to pick up the new plugins:  opencode service restart"
    Write-Host "Then use /pm to manage plugins, /notify for notification settings, /todos for the task list, /park + /resume to put work aside, and /find to search past sessions."
}
else {
    Write-Host "Nothing new to install. Existing plugins were left untouched."
}
Write-Host ""
