$ErrorActionPreference = "Stop"

$PluginId = "agy-powertools-mods-zmemory"
$SrcDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$TargetDir = Join-Path $env:USERPROFILE ".gemini\config\plugins\$PluginId"

New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null

$Items = @("plugin.json", "package.json", "mcp_config.json", "hooks.json", "README.md", "LICENSE", "assets", "lib", "rules", "scripts", "sidecars", "skills")
foreach ($Item in $Items) {
  $SrcPath = Join-Path $SrcDir $Item
  $DstPath = Join-Path $TargetDir $Item
  if (Test-Path $SrcPath) {
    if (Test-Path $DstPath) { Remove-Item -Recurse -Force $DstPath }
    Copy-Item -Recurse -Force $SrcPath $DstPath
  }
}

Write-Host "Installed $PluginId to $TargetDir"
Write-Host "Open Antigravity -> Plugins to enable ZMemory for Antigravity."
