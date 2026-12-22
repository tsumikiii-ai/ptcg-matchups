@echo off
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js not found. Please install Node.js 18 or newer first.
  pause
  exit /b 1
)

node scripts\update.mjs
if errorlevel 1 (
  echo.
  echo [FAILED] Update failed. Fetched data has been cached; run again to resume.
) else (
  echo.
  echo [DONE] Open dist\ptcg-matchups.html or double-click open.cmd to view.
)
echo.
pause
