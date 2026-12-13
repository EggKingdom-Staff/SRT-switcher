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
node -e "try{process.exit(require('ws/package.json').version===require('./package.json').dependencies.ws?0:1)}catch{process.exit(1)}"
if errorlevel 1 (
  call npm ci --omit=dev --ignore-scripts --no-audit --no-fund
  if errorlevel 1 (
    echo OCS dependency installation failed.
    pause
    exit /b 1
  )
)
set "EGK_SWITCHER_PORT=17744"
node server.mjs --open
pause
