@echo off
setlocal
if exist "%~dp0data\config.local.json" set "OPENCODE_ADAPTER_DATA=%~dp0data"
if exist "%~dp0data\config.local.json" set "OPENCODE_ADAPTER_CONFIG=%~dp0data\config.local.json"
call "%~dp0app\setup-route64.cmd" %*
