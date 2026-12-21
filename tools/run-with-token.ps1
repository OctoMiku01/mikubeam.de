# Loads MUSIC_ADMIN_TOKEN (from current session, DPAPI file %LOCALAPPDATA%\mikubeam\music-admin-token.xml,
# or User env fallback) strictly for one child `node` invocation.
$ErrorActionPreference = "Stop"
$tokenFile = Join-Path $env:LOCALAPPDATA "mikubeam\music-admin-token.xml"

if (-not $env:MUSIC_ADMIN_TOKEN -and (Test-Path -LiteralPath $tokenFile)) {
  $sec = Import-Clixml -LiteralPath $tokenFile
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
  try {
    $env:MUSIC_ADMIN_TOKEN = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  }
}
if (-not $env:MUSIC_ADMIN_TOKEN) {
  $env:MUSIC_ADMIN_TOKEN = [Environment]::GetEnvironmentVariable("MUSIC_ADMIN_TOKEN", "User")
}
if (-not $env:MUSIC_ADMIN_TOKEN) {
  Write-Host "MUSIC_ADMIN_TOKEN ist noch nicht hinterlegt. Einmalig speichern in PowerShell:"
  Write-Host "  powershell -ExecutionPolicy Bypass -File tools\set-admin-token.ps1"
  exit 1
}

[Console]::OutputEncoding = [Text.Encoding]::UTF8
& node @args
exit $LASTEXITCODE
