#Requires -Version 5.1
<#
.SYNOPSIS
    Installs OpenCode plugins from this package without overwriting existing files.

.DESCRIPTION
    Copies missing single-file plugins into <TargetRoot>\plugins\<name>.js and
    folder plugins (manager, notify, todo-tracker, stash-session, session-finder,
    jira-comment, injection-guard) into <TargetRoot>\plugins\<folder>\ with runtime files only.
    Any file or folder that already exists is left completely untouched
    (including local edits and custom plugins).

    Compatible with Windows PowerShell 5.1 and PowerShell 7+.

    If PowerShell blocks the script ("running scripts is disabled" or
    "not digitally signed"), unblock it and run with Bypass:

        Unblock-File .\install.ps1
        powershell -ExecutionPolicy Bypass -File .\install.ps1

.PARAMETER TargetRoot
    OpenCode config root. Default (first match):
      1) OPENCODE_CONFIG_DIR
      2) XDG_CONFIG_HOME\opencode
      3) $HOME\.config\opencode   (Windows: %USERPROFILE%\.config\opencode)
    This matches OpenCode 2.4.2. For a single project, pass the project's
    .opencode folder. OpenCode does not use %APPDATA%\opencode for CLI config.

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

function Test-IsPackageRoot {
    param([string]$Root)
    if ([string]::IsNullOrWhiteSpace($Root)) { return $false }
    $probe = Join-Path (Join-Path $Root "memory") "memory.js"
    return (Test-Path -LiteralPath $probe)
}

function Get-SafeCommandPath {
    param($Command)
    if ($null -eq $Command) { return "" }
    foreach ($name in @("Path", "Source")) {
        $prop = $Command.PSObject.Properties[$name]
        if ($null -ne $prop -and -not [string]::IsNullOrWhiteSpace([string]$prop.Value)) {
            return [string]$prop.Value
        }
    }
    return ""
}

function Resolve-ExistingPath {
    param([string]$Path)
    if ([string]::IsNullOrWhiteSpace($Path)) { return "" }
    if (-not (Test-Path -LiteralPath $Path)) { return $Path }
    return (Resolve-Path -LiteralPath $Path).Path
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
    @{ Name = "jira-comment"; Files = @("server.js", "shared.js", "tui.js") },
    @{ Name = "injection-guard"; Files = @("server.js", "tui.js") }
)

function Test-PackageComplete {
    param([string]$Root)
    if (-not (Test-IsPackageRoot $Root)) { return $false }
    foreach ($name in $SingleFilePlugins) {
        $src = Join-Path (Join-Path $Root $name) ($name + ".js")
        if (-not (Test-Path -LiteralPath $src)) { return $false }
    }
    foreach ($folder in $FolderPlugins) {
        foreach ($file in $folder.Files) {
            $src = Join-Path (Join-Path $Root $folder.Name) $file
            if (-not (Test-Path -LiteralPath $src)) { return $false }
        }
    }
    return $true
}

function Find-NestedPackageRoot {
    param([string]$Root)
    if ([string]::IsNullOrWhiteSpace($Root) -or -not (Test-Path -LiteralPath $Root)) {
        return $null
    }
    $matches = @(Get-ChildItem -LiteralPath $Root -Directory -ErrorAction SilentlyContinue |
        Where-Object { Test-IsPackageRoot $_.FullName })
    if ($matches.Count -eq 1) {
        return $matches[0].FullName
    }
    return $null
}

function Get-DefaultTargetRoot {
    if (-not [string]::IsNullOrWhiteSpace($env:OPENCODE_CONFIG_DIR)) {
        return @{ Path = $env:OPENCODE_CONFIG_DIR; Source = "OPENCODE_CONFIG_DIR" }
    }
    if (-not [string]::IsNullOrWhiteSpace($env:XDG_CONFIG_HOME)) {
        return @{ Path = (Join-Path $env:XDG_CONFIG_HOME "opencode"); Source = "XDG_CONFIG_HOME" }
    }
    # Do not use $home: PowerShell variable names are case-insensitive, and $HOME is read-only.
    $userProfile = $null
    if (-not [string]::IsNullOrWhiteSpace($HOME)) { $userProfile = $HOME }
    if ([string]::IsNullOrWhiteSpace($userProfile)) { $userProfile = $env:USERPROFILE }
    if ([string]::IsNullOrWhiteSpace($userProfile)) { $userProfile = $env:HOME }
    if ([string]::IsNullOrWhiteSpace($userProfile)) {
        throw "Cannot resolve the user profile directory. Pass -TargetRoot explicitly."
    }
    return @{ Path = (Join-Path (Join-Path $userProfile ".config") "opencode"); Source = "default" }
}

function Write-InstallFailure {
    param([string]$Message)
    Write-Host ""
    Write-Host ("ERROR: {0}" -f $Message) -ForegroundColor Red
    Write-Host ""
    Write-Host "The installer could not finish. Common fixes on Windows:"
    Write-Host "  1. Run it from the extracted package folder (the one that contains"
    Write-Host "     memory\, notify\ and install.ps1). If you extracted a GitHub ZIP,"
    Write-Host "     open the inner opencode-plugins-main (or similar) folder first."
    Write-Host "  2. If you see 'running scripts is disabled' or 'not digitally signed':"
    Write-Host "       Unblock-File .\install.ps1"
    Write-Host "       powershell -ExecutionPolicy Bypass -File .\install.ps1"
    Write-Host "  3. Do not paste the script into PowerShell; run the .ps1 file itself."
    Write-Host "  4. Default install path is %USERPROFILE%\.config\opencode (not %APPDATA%)."
    Write-Host "     Override with -TargetRoot, or set OPENCODE_CONFIG_DIR / XDG_CONFIG_HOME."
    Write-Host "  If this window was opened by double-clicking and is about to close,"
    Write-Host "  run the commands above from an already-open PowerShell window instead."
}

function Wait-OnWindowsError {
    if ($env:OS -ne "Windows_NT") { return }
    if ($env:OPENCODE_INSTALL_NOPAUSE -eq "1") { return }
    $redirected = $false
    try { $redirected = [Console]::IsOutputRedirected } catch { $redirected = $false }
    if ($redirected) { return }
    Write-Host ""
    Write-Host "Waiting 20 seconds so you can read this message..."
    Start-Sleep -Seconds 20
}

$script:Invocation = $MyInvocation

try {
    $targetSource = "param"
    if ([string]::IsNullOrWhiteSpace($TargetRoot)) {
        $resolvedDefault = Get-DefaultTargetRoot
        $TargetRoot = $resolvedDefault.Path
        $targetSource = $resolvedDefault.Source
    }

    $PackageRoot = $PSScriptRoot
    if ([string]::IsNullOrWhiteSpace($PackageRoot)) {
        $cmdPath = Get-SafeCommandPath -Command $script:Invocation.MyCommand
        if (-not [string]::IsNullOrWhiteSpace($cmdPath)) {
            $PackageRoot = Split-Path -Parent $cmdPath
        }
    }
    if ([string]::IsNullOrWhiteSpace($PackageRoot)) {
        $PackageRoot = (Get-Location).Path
    }
    $PackageRoot = Resolve-ExistingPath $PackageRoot

    $packageNote = ""
    if (-not (Test-PackageComplete $PackageRoot)) {
        $nested = Find-NestedPackageRoot $PackageRoot
        if (-not [string]::IsNullOrWhiteSpace($nested)) {
            $PackageRoot = Resolve-ExistingPath $nested
            $packageNote = " (nested package folder)"
        }
    }

    if (-not [System.IO.Path]::IsPathRooted($TargetRoot)) {
        $TargetRoot = Join-Path (Get-Location).Path $TargetRoot
    }
    $TargetRoot = [System.IO.Path]::GetFullPath($TargetRoot)

    $PluginsDest = Join-Path $TargetRoot "plugins"

    Write-Host ""
    Write-Host "OpenCode plugins installer" -ForegroundColor Cyan
    Write-Host ("Package:  {0}{1}" -f $PackageRoot, $packageNote)
    if ($targetSource -eq "param" -or $targetSource -eq "default") {
        Write-Host ("Target:   {0}" -f $TargetRoot)
    }
    else {
        Write-Host ("Target:   {0}  (from {1})" -f $TargetRoot, $targetSource)
    }
    if ($DryRun) {
        Write-Host "Mode:     dry-run (no files will be written)" -ForegroundColor Cyan
    }
    else {
        Write-Host "Mode:     install (existing files are never overwritten)"
    }
    Write-Host ""

    if (-not (Test-PackageComplete $PackageRoot)) {
        throw ("Package files were not found next to the script (looked in '{0}'). This usually means the GitHub ZIP was extracted and the inner folder was not opened, or only install.ps1 was copied out." -f $PackageRoot)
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
            $created = $false
            try {
                New-Item -ItemType Directory -Path $destDir -Force | Out-Null
                $created = $true
                foreach ($file in $folder.Files) {
                    $src = Join-Path $srcDir $file
                    Copy-Item -LiteralPath $src -Destination (Join-Path $destDir $file)
                }
            }
            catch {
                if ($created -and (Test-Path -LiteralPath $destDir)) {
                    Remove-Item -LiteralPath $destDir -Recurse -Force
                }
                throw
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
        Write-Host "Then use /pm to manage plugins, /notify for notification settings, /todos for the task list, /park + /resume to put work aside, /find to search past sessions, and /jira-comment to post a short ticket changelog."
    }
    else {
        Write-Host "Nothing new to install. Existing plugins were left untouched."
    }
    Write-Host ""
}
catch {
    Write-InstallFailure -Message $_.Exception.Message
    Wait-OnWindowsError
    exit 1
}
