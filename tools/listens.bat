@echo off
rem Any command of scripts/listens.mjs, for the terminal, e.g.
rem   tools\listens.bat find Miku
rem   tools\listens.bat mark-ok "ByTheWay Sato" "Adachi Rei"
rem Without a command (or double-clicked) it lists them all; see also BEFEHLE.md.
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
if "%~1"=="" (
  node scripts\listens.mjs
  pause
  exit /b 0
)
node scripts\listens.mjs %*
