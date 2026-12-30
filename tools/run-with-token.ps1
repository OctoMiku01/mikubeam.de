# Loads MUSIC_ADMIN_TOKEN (from current session, DPAPI file %LOCALAPPDATA%\mikubeam\music-admin-token.xml,
# or User env fallback) strictly for one allowlisted repo script invocation.
$ErrorActionPreference = "Stop"
$repoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..")).Path
$allowedScripts = @(
  "scripts\listens.mjs",
  "scripts\fix-ui.mjs",
  "scripts\vocadb-sync.mjs",
  "scripts\backup-listens.mjs"
)
if (-not $args -or $args.Count -lt 1) {
  Write-Error "Kein Skript angegeben."
  exit 1
}
$requested = ([string]$args[0] -replace '/', '\') -replace '^(?:\.\\)+', ''
if ($allowedScripts -notcontains $requested) {
  Write-Error "Unzulässiges Skript für run-with-token.ps1: $requested"
  exit 1
}
$scriptPath = (Resolve-Path -LiteralPath (Join-Path $repoRoot $requested)).Path
$restArgs = if ($args.Count -gt 1) { @($args[1..($args.Count - 1)]) } else { @() }

$tokenFile = Join-Path $env:LOCALAPPDATA "mikubeam\music-admin-token.xml"
$loadedHere = $false

if (-not $env:MUSIC_ADMIN_TOKEN -and (Test-Path -LiteralPath $tokenFile)) {
  $sec = Import-Clixml -LiteralPath $tokenFile
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
  try {
    $env:MUSIC_ADMIN_TOKEN = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
    $loadedHere = $true
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  }
}
if (-not $env:MUSIC_ADMIN_TOKEN) {
  $env:MUSIC_ADMIN_TOKEN = [Environment]::GetEnvironmentVariable("MUSIC_ADMIN_TOKEN", "User")
  if ($env:MUSIC_ADMIN_TOKEN) { $loadedHere = $true }
}
if (-not $env:MUSIC_ADMIN_TOKEN) {
  Write-Host "MUSIC_ADMIN_TOKEN ist noch nicht hinterlegt. Einmalig speichern in PowerShell:"
  Write-Host "  powershell -ExecutionPolicy Bypass -File tools\set-admin-token.ps1"
  exit 1
}

[Console]::OutputEncoding = [Text.Encoding]::UTF8
$nodeExe = (Get-Command node.exe -CommandType Application).Source
try {
  & $nodeExe $scriptPath @restArgs
  exit $LASTEXITCODE
} finally {
  if ($loadedHere) { Remove-Item Env:MUSIC_ADMIN_TOKEN -ErrorAction SilentlyContinue }
}
