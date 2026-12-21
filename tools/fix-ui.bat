@echo off
rem Opens the correction page for the listening history in the browser (scripts/fix-ui.mjs):
rem suspicious songs with suggestions from VocaDB, search, corrections, clean history.
rem Close this window (or press Ctrl+C) to stop it. Extra options are passed on, e.g. --port 5200.
setlocal
chcp 65001 >nul
cd /d "%~dp0.."
where node >nul 2>nul || (echo Node.js was not found. Install it from https://nodejs.org and try again. & pause & exit /b 1)
powershell -NoProfile -ExecutionPolicy Bypass -File tools\run-with-token.ps1 scripts\fix-ui.mjs %*
pause
