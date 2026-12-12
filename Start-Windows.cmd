@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Install Node.js 22.15 or newer, then run this file again.
  echo https://nodejs.org/
  pause
  exit /b 1
)
set "EGK_SWITCHER_PORT=17744"
node server.mjs --open
pause
