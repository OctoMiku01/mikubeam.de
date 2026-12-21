# Sets up the periodic tasks around mikubeam.de in the Windows Task Scheduler for the current user,
# all in one go (run it again after moving the repos; it updates the tasks):
#
#   listening-history backup   Sundays 12:00 - backup of the listening history (backup.ps1 in the
#                              listening-history repo next to this one; set up by its install-task.ps1)
#   mikubeam vocadb-sync       Sundays 13:00 - looks the week's new songs up on VocaDB
#                              (tools\vocadb-sync-task.ps1, log in tools\vocadb-sync.log)
#
# If the computer was off at that time, a task runs as soon as possible afterwards. Tasks run only
# while you are logged on (git and the token from setx need your account) and only with a network.
#
#   powershell -ExecutionPolicy Bypass -File tools\install-tasks.ps1           (install or update)
#   powershell -ExecutionPolicy Bypass -File tools\install-tasks.ps1 -List     (show the tasks)
#   powershell -ExecutionPolicy Bypass -File tools\install-tasks.ps1 -Remove   (remove them)

param([switch]$Remove, [switch]$List)

$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
$backupInstaller = Join-Path (Split-Path -Parent $repo) "listening-history\install-task.ps1"
$backupTask = "listening-history backup"
$syncTask = "mikubeam vocadb-sync"
$tasks = @($backupTask, $syncTask)

function Show-Tasks {
  foreach ($name in $tasks) {
    $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    if (-not $task) { Write-Output ("  {0,-26} not installed" -f $name); continue }
    $info = Get-ScheduledTaskInfo -TaskName $name
    $last = if ($info.LastRunTime -and $info.LastRunTime.Year -gt 2000) { "{0:yyyy-MM-dd HH:mm} (result {1})" -f $info.LastRunTime, $info.LastTaskResult } else { "never" }
    Write-Output ("  {0,-26} {1,-8} next {2:yyyy-MM-dd HH:mm}, last {3}" -f $name, $task.State, $info.NextRunTime, $last)
  }
}

if ($List) {
  Show-Tasks
  exit 0
}

if ($Remove) {
  foreach ($name in $tasks) {
    if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) {
      Unregister-ScheduledTask -TaskName $name -Confirm:$false
      Write-Output "Removed the task '$name'."
    } else {
      Write-Output "The task '$name' wasn't installed."
    }
  }
  exit 0
}

# 1. The backup: its own installer, so the task is defined in one place only.
if (Test-Path -LiteralPath $backupInstaller) {
  & powershell -NoProfile -ExecutionPolicy Bypass -File $backupInstaller
  if ($LASTEXITCODE -ne 0) { throw "Setting up '$backupTask' failed." }
} else {
  Write-Warning "listening-history repo not found next to this one ($backupInstaller) - skipped '$backupTask'."
}

# 2. The VocaDB sync, an hour after the backup.
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { throw "Node.js was not found (needed for '$syncTask'): install it from https://nodejs.org." }
$tokenFile = Join-Path $env:LOCALAPPDATA "mikubeam\music-admin-token.xml"
if (-not (Test-Path -LiteralPath $tokenFile) -and -not [Environment]::GetEnvironmentVariable("MUSIC_ADMIN_TOKEN", "User")) {
  Write-Warning "MUSIC_ADMIN_TOKEN is not saved yet - the sync will fail until you run: powershell -ExecutionPolicy Bypass -File tools\set-admin-token.ps1"
}
$script = Join-Path $PSScriptRoot "vocadb-sync-task.ps1"
$action = New-ScheduledTaskAction -Execute "powershell.exe" `
  -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$script`"" `
  -WorkingDirectory $repo
$trigger = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Sunday -At "13:00"
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -RunOnlyIfNetworkAvailable `
  -ExecutionTimeLimit (New-TimeSpan -Hours 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive
Register-ScheduledTask -TaskName $syncTask -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
  -Description "Weekly VocaDB lookup of new songs for mikubeam.de (voices, artist links): $script" -Force | Out-Null
Write-Output "Installed the task '$syncTask': Sundays 13:00 (or as soon as possible after that)."

Write-Output ""
Show-Tasks
Write-Output ""
Write-Output "Run one now:  Start-ScheduledTask -TaskName '$syncTask'   (log: tools\vocadb-sync.log)"
