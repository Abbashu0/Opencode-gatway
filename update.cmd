@echo off
setlocal
cd /d "%~dp0"
where git >nul 2>nul || (echo Git is required to update. & pause & exit /b 1)
if not exist ".git" (echo This folder is not a Git clone. & pause & exit /b 1)
powershell -NoProfile -Command "try { if ((Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 http://127.0.0.1:8095/live).StatusCode -eq 200) { exit 1 } } catch {}; exit 0"
if errorlevel 1 (echo Stop the gateway with stop.cmd before updating. & pause & exit /b 1)
git diff --quiet || (echo Local tracked changes detected. No files were changed. & pause & exit /b 1)
git diff --cached --quiet || (echo Staged changes detected. No files were changed. & pause & exit /b 1)
set "GIT_TERMINAL_PROMPT=0"
git pull --ff-only
if errorlevel 1 (echo Update failed. Check repository access and network. Your local data was preserved. & pause & exit /b 1)
if exist "app\data\install-ready" del /q "app\data\install-ready"
echo Updated successfully. Local data and settings were preserved.
echo The next start will verify dependencies.
pause
