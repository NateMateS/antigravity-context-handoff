<#
.SYNOPSIS
Installs or updates the Context Handoff plugin into Antigravity's user plugins folder.

.PARAMETER TargetDir
Destination plugin folder. Defaults to "$env:USERPROFILE\.gemini\config\plugins\context-handoff".

.PARAMETER ForceConfig
Overwrite an existing config.json instead of preserving your custom thresholds.
#>
param(
    [string]$TargetDir = (Join-Path $env:USERPROFILE ".gemini\config\plugins\context-handoff"),
    [switch]$ForceConfig
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path

New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null

foreach ($file in @("plugin.json", "hooks.json", "mcp_config.json")) {
    Copy-Item -Force (Join-Path $RepoRoot $file) (Join-Path $TargetDir $file)
}

$targetCfg = Join-Path $TargetDir "config.json"
if ($ForceConfig -or -not (Test-Path $targetCfg)) {
    Copy-Item -Force (Join-Path $RepoRoot "config.json") $targetCfg
} else {
    Write-Host "Preserving existing $targetCfg (pass -ForceConfig to overwrite)."
}

foreach ($dir in @("scripts", "skills", "ui", "assets")) {
    $srcDir = Join-Path $RepoRoot $dir
    $dstDir = Join-Path $TargetDir $dir
    if (Test-Path $dstDir) {
        Remove-Item -Recurse -Force $dstDir
    }
    Copy-Item -Recurse -Force $srcDir $dstDir
    Get-ChildItem -Path $dstDir -Recurse -Directory -Filter "__pycache__" | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host ""
Write-Host "Installed Context Handoff plugin to: $TargetDir"
Write-Host "Antigravity discovers plugins automatically. If the MCP server was already running,"
Write-Host "restart 'context-handoff_monitor' from Settings -> MCP Servers to pick up changes."
