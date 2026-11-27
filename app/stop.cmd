@echo off
setlocal
cd /d "%~dp0"
set "NODE_BIN=%~dp0node-runtime\node.exe"
if not exist "%NODE_BIN%" set "NODE_BIN=node"
"%NODE_BIN%" "%~dp0stop.js"
pause
