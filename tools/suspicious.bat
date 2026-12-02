@echo off
rem Lists the songs that look split wrongly from a video title, each with a fix command and
rem suggestions from VocaDB / MusicBrainz (listens.mjs suspicious --lookup). Add --all for every one.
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
node scripts\listens.mjs suspicious --lookup %*
pause
