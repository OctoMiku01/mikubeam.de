# Saves MUSIC_ADMIN_TOKEN encrypted with Windows DPAPI (only readable by your Windows user on this
# PC) into %LOCALAPPDATA%\mikubeam\music-admin-token.xml. Used automatically by the local tools
# (tools\*.bat, tools\vocadb-sync-task.ps1) and listening-history\backup.ps1, without exposing the
# token in global environment variables (setx).
#
#   powershell -ExecutionPolicy Bypass -File tools\set-admin-token.ps1

$ErrorActionPreference = "Stop"
$dir = Join-Path $env:LOCALAPPDATA "mikubeam"
$file = Join-Path $dir "music-admin-token.xml"

$sec = Read-Host "MUSIC_ADMIN_TOKEN eingeben (Eingabe bleibt verborgen)" -AsSecureString
if (-not $sec -or $sec.Length -eq 0) {
  Write-Error "Kein Token eingegeben – nichts gespeichert."
  exit 1
}
New-Item -ItemType Directory -Force -Path $dir | Out-Null
Export-Clixml -LiteralPath $file -InputObject $sec
Write-Output "MUSIC_ADMIN_TOKEN sicher per Windows-DPAPI gespeichert: $file"
if ([Environment]::GetEnvironmentVariable("SCROBBLE_TOKEN", "User")) {
  Write-Output ""
  Write-Output "Hinweis: In deinen Benutzer-Umgebungsvariablen liegt noch das alte SCROBBLE_TOKEN."
  Write-Output 'Falls du es nicht mehr lokal brauchst, kannst du es entfernen mit:'
  Write-Output '  [Environment]::SetEnvironmentVariable("SCROBBLE_TOKEN", $null, "User")'
}
