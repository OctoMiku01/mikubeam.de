@echo off
rem Sets up the periodic tasks around mikubeam.de in the Windows Task Scheduler (install-tasks.ps1):
rem the weekly backup of the listening history and the weekly VocaDB sync of new songs.
rem Options are passed on: -List shows the tasks, -Remove removes them.
setlocal
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-tasks.ps1" %*
pause
