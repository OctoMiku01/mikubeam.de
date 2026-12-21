@echo off
rem Any command of scripts/listens.mjs, for the terminal, e.g.
rem   tools\listens.bat find Miku
rem   tools\listens.bat mark-ok "ByTheWay Sato" "Adachi Rei"
rem Without a command (or double-clicked) it lists them all; see also BEFEHLE.md.
setlocal
chcp 65001 >nul
cd /d "%~dp0.."
where node >nul 2>nul || (echo Node.js was not found. Install it from https://nodejs.org and try again. & pause & exit /b 1)
if "%~1"=="" (
  powershell -NoProfile -ExecutionPolicy Bypass -File tools\run-with-token.ps1 scripts\listens.mjs
  pause
  exit /b 0
)
powershell -NoProfile -ExecutionPolicy Bypass -File tools\run-with-token.ps1 scripts\listens.mjs %*
