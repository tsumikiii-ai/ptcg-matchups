@echo off
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js not found. Please install Node.js 18 or newer first.
  pause
  exit /b 1
)

node scripts\serve.mjs --open
if errorlevel 1 (
  echo.
  echo [ERROR] Local helper failed to start. You can still open dist\ptcg-matchups.html directly.
  pause
)
