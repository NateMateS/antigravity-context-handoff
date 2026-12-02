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
        Remove-Item -Recurse -Force $lp
    }
}

foreach ($file in @("plugin.json", "hooks.json", "config.json")) {
    Copy-Item -Force (Join-Path $RepoRoot $file) (Join-Path $TargetDir $file)
}

foreach ($dir in @("scripts", "skills", "sidecars", "assets")) {
    $srcDir = Join-Path $RepoRoot $dir
    $dstDir = Join-Path $TargetDir $dir
    if (Test-Path $dstDir) {
        Remove-Item -Recurse -Force $dstDir
    }
    Copy-Item -Recurse -Force $srcDir $dstDir
}

Write-Host ""
Write-Host "Installed Context Handoff v2.0.0 to: $TargetDir"
Write-Host "User threshold overrides live in Antigravity's PLUGIN_DATA/config.json and survive updates."
Write-Host "Open the sidecar panel from the '+' side-pane menu or via [Context Handoff](sidecar://context-handoff/monitor/)."
