# Runs scripts/vocadb-sync.mjs for the weekly scheduled task (set up by install-tasks.ps1): the
# output goes to tools\vocadb-sync.log (not in git), and a failed run shows a Windows notification.
# Can also be run by hand:
#
#   powershell -ExecutionPolicy Bypass -File tools\vocadb-sync-task.ps1 [-NoNotify]

param([switch]$NoNotify)

$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
$logFile = Join-Path $PSScriptRoot "vocadb-sync.log"

function Write-Log([string]$Message) {
  $line = "{0}  {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $Message
  Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8
  Write-Output $line
}

# A Windows notification (Windows PowerShell 5.1 can use the toast API directly), as in backup.ps1.
function Show-Notification([string]$Title, [string]$Text) {
  if ($NoNotify) { return }
  try {
    [void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
    $xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
    $texts = $xml.GetElementsByTagName("text")
    [void]$texts.Item(0).AppendChild($xml.CreateTextNode($Title))
    [void]$texts.Item(1).AppendChild($xml.CreateTextNode($Text))
    $appId = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe"
    [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show([Windows.UI.Notifications.ToastNotification]::new($xml))
  } catch {
    Write-Log "Notification failed: $($_.Exception.Message)"
  }
}

# Keep the log from growing forever: the last 2000 lines once it passes 1 MB.
if ((Test-Path -LiteralPath $logFile) -and (Get-Item -LiteralPath $logFile).Length -gt 1MB) {
  $tail = Get-Content -LiteralPath $logFile -Tail 2000 -Encoding UTF8
  Set-Content -LiteralPath $logFile -Value $tail -Encoding UTF8
}

# Load MUSIC_ADMIN_TOKEN from Windows DPAPI file (preferred) or User env fallback.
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
if (-not $env:MUSIC_ADMIN_TOKEN) { $env:MUSIC_ADMIN_TOKEN = [Environment]::GetEnvironmentVariable("MUSIC_ADMIN_TOKEN", "User") }
if (-not $env:MUSIC_ADMIN_TOKEN) {
  Write-Log "MUSIC_ADMIN_TOKEN is not set (run: powershell -ExecutionPolicy Bypass -File tools\set-admin-token.ps1)."
  Show-Notification "VocaDB sync failed" "MUSIC_ADMIN_TOKEN is not set."
  exit 1
}

Write-Log "VocaDB sync started"
# Node writes UTF-8; without this, Japanese titles end up garbled in the log.
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Push-Location -LiteralPath $repo
try {
  $ErrorActionPreference = "Continue" # node's stderr is part of the output, not a PowerShell error
  $output = & node scripts\vocadb-sync.mjs 2>&1
  $code = $LASTEXITCODE
} finally {
  $ErrorActionPreference = "Stop"
  Pop-Location
}
foreach ($line in $output) { Add-Content -LiteralPath $logFile -Value "    $line" -Encoding UTF8 }

if ($code -ne 0) {
  Write-Log "VocaDB sync failed (exit code $code)"
  Show-Notification "VocaDB sync failed" "Details in tools\vocadb-sync.log (mikubeam.de repo)."
  exit $code
}
Write-Log "VocaDB sync done"
