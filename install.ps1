<#
.SYNOPSIS
Installs or updates the Context Handoff plugin into Antigravity's user plugins folder.

.PARAMETER TargetDir
Destination plugin folder. Defaults to "$env:USERPROFILE\.gemini\config\plugins\context-handoff".
#>
param(
    [string]$TargetDir = (Join-Path $env:USERPROFILE ".gemini\config\plugins\context-handoff")
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path

New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null

# Clean up any legacy v1 MCP/UI files if upgrading from v1.x
foreach ($legacy in @("mcp_config.json", "ui")) {
    $lp = Join-Path $TargetDir $legacy
    if (Test-Path $lp) {
        Remove-Item -Recurse -Force $lp -ErrorAction SilentlyContinue
    }
}

foreach ($file in @("plugin.json", "hooks.json", "config.json")) {
    Copy-Item -Force (Join-Path $RepoRoot $file) (Join-Path $TargetDir $file)
}

# Copy files in-place so updating works even while the sidecar holds sidecars\monitor as its cwd on Windows
foreach ($dir in @("scripts", "skills", "sidecars", "assets")) {
    $srcDir = Join-Path $RepoRoot $dir
    $dstDir = Join-Path $TargetDir $dir
    New-Item -ItemType Directory -Force -Path $dstDir | Out-Null
    Get-ChildItem -Path $srcDir -Recurse -File | ForEach-Object {
        $rel = $_.FullName.Substring($srcDir.Length).TrimStart('\', '/')
        $destFile = Join-Path $dstDir $rel
        $destParent = Split-Path -Parent $destFile
        if (-not (Test-Path $destParent)) {
            New-Item -ItemType Directory -Force -Path $destParent | Out-Null
        }
        Copy-Item -Force $_.FullName $destFile
    }
}

Write-Host ""
Write-Host "Installed Context Handoff v2.14.0 to: $TargetDir"
Write-Host "User threshold overrides live in Antigravity's PLUGIN_DATA/config.json and survive updates."
Write-Host "Reopen [Context Handoff](sidecar://context-handoff/monitor/) to load updated UI assets."
