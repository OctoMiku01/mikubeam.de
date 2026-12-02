@echo off
rem Looks new songs of the listening history up on VocaDB (voices for the statistics, artist
rem links): at most 200 per run, most played first (scripts/vocadb-sync.mjs). Options are passed
rem on, e.g. --max 50, --dry-run, --refresh.
setlocal
chcp 65001 >nul
cd /d "%~dp0.."
where node >nul 2>nul || (echo Node.js was not found. Install it from https://nodejs.org and try again. & pause & exit /b 1)
if not defined SCROBBLE_TOKEN (
  echo SCROBBLE_TOKEN is not set. Save it once in PowerShell:
  echo   setx SCROBBLE_TOKEN "your token from the scrobbler apps"
  echo then open a new window and start this again.
  pause
  exit /b 1
)
node scripts\vocadb-sync.mjs %*
pause
