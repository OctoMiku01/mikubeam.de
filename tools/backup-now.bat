@echo off
rem Runs the backup of the listening history right now, as the weekly scheduled task does
rem (backup.ps1 in the listening-history repo next to this one: download, check, commit, push).
rem Options are passed on, e.g. -Force after deliberately deleting many listens.
setlocal
chcp 65001 >nul
cd /d "%~dp0.."
if not exist "..\listening-history\backup.ps1" (
  echo The listening-history repo was not found next to this one: ..\listening-history
  pause
  exit /b 1
)
powershell -NoProfile -ExecutionPolicy Bypass -File "..\listening-history\backup.ps1" %*
echo.
echo Log: ..\listening-history\backup.log
pause
