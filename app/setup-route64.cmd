@echo off
setlocal
set "CALLER=%CD%"
cd /d "%~dp0"
if not exist "%~dp0tools\setup-route64.js" goto incomplete
set "NODE_BIN=%~dp0node-runtime\node.exe"
if not exist "%NODE_BIN%" set "NODE_BIN=node"
if /i "%NODE_BIN%"=="node" where node >nul 2>nul
if errorlevel 1 goto needinstall
"%NODE_BIN%" "%~dp0tools\setup-route64.js" --base "%CALLER%" %*
if errorlevel 1 goto failed
rem Keep a double-clicked window readable without blocking an agent's shell.
ping -n 5 127.0.0.1 >nul
exit /b 0

:incomplete
echo setup-route64.js is missing. Use the complete gateway folder.
pause
exit /b 1

:needinstall
echo Run install.cmd once before configuring Route64.
pause
exit /b 1

:failed
echo.
echo Route64 setup did not finish. Fix the message above and run it again.
echo Your existing tunnel files and the channel ledger were not deleted.
pause
exit /b 1
