@echo off
cd /d "%~dp0"
if exist "%~dp0data\install-ready" goto installed
set "OPENCODE_FORCE_DEPS=1"
call "%~dp0install.cmd" /auto
if errorlevel 1 goto failed
set "OPENCODE_FORCE_DEPS="
if not exist "%~dp0data" mkdir "%~dp0data"
echo ready>"%~dp0data\install-ready"
:installed
if not exist "%~dp0server.js" goto incomplete
if not exist "%~dp0monitor.js" goto incomplete

set "NODE_BIN=%~dp0node-runtime\node.exe"
if not exist "%NODE_BIN%" set "NODE_BIN=node"
if /i not "%NODE_BIN%"=="node" goto node_ready
where node >nul 2>nul
if errorlevel 1 goto needinstall
:node_ready

rem ---------- Route64 guard ----------
rem Channels stay off until an owner's own tunnel is installed, so a fresh
rem clone starts on the direct connection. Once setup enables channels, a
rem missing template is a real problem and must not look like a quota wall.
"%NODE_BIN%" -e "let s={};try{s=require(process.argv[1])}catch{};process.exit(s.channelsEnabled===true&&!require('fs').existsSync(process.argv[2])?1:0)" "%~dp0data\settings.json" "%~dp0data\route64\template.conf"
if errorlevel 1 goto route64_missing

set "TUI=0"
if not exist "%~dp0monitor-opentui.mjs" goto tui_ready
if not exist "%~dp0node_modules\@opentui\core\package.json" goto tui_ready
if not exist "%~dp0node_modules\@opentui\core-win32-x64\package.json" if not exist "%~dp0node_modules\@opentui\core-win32-arm64\package.json" goto tui_ready
set "TUI=1"
set "BUN_BIN="
rem Inline version checks instead of `call :try_bun`: cmd.exe can miss a label
rem below the current position in a batch file saved with LF line endings, and
rem one failed first call was enough to fall back to the plain dashboard on a
rem machine that has the bundled Bun but no global one.
if not defined BUN_BIN if exist "%~dp0node_modules\@oven\bun-windows-x64\bin\bun.exe" (
  "%~dp0node_modules\@oven\bun-windows-x64\bin\bun.exe" "%~dp0lib\bun-version.cjs" >nul 2>nul
  if not errorlevel 1 set "BUN_BIN=%~dp0node_modules\@oven\bun-windows-x64\bin\bun.exe"
)
if not defined BUN_BIN if exist "%~dp0node_modules\@oven\bun-windows-aarch64\bin\bun.exe" (
  "%~dp0node_modules\@oven\bun-windows-aarch64\bin\bun.exe" "%~dp0lib\bun-version.cjs" >nul 2>nul
  if not errorlevel 1 set "BUN_BIN=%~dp0node_modules\@oven\bun-windows-aarch64\bin\bun.exe"
)
if not defined BUN_BIN if exist "%~dp0node_modules\bun\bin\bun.exe" (
  "%~dp0node_modules\bun\bin\bun.exe" "%~dp0lib\bun-version.cjs" >nul 2>nul
  if not errorlevel 1 set "BUN_BIN=%~dp0node_modules\bun\bin\bun.exe"
)
for /f "delims=" %%b in ('where bun 2^>nul') do if not defined BUN_BIN (
  "%%b" "%~dp0lib\bun-version.cjs" >nul 2>nul
  if not errorlevel 1 set "BUN_BIN=%%b"
)
if not defined BUN_BIN set "TUI=0"

:tui_ready
if /i "%~1"=="/bg" goto background
if /i "%~1"=="--background" goto background
chcp 65001 >nul
set "OPENCODE_ADAPTER_NODE=%NODE_BIN%"
rem Keep the background starter from writing over the live terminal dashboard.
if not exist "%~dp0data" mkdir "%~dp0data"
start "" /b "%NODE_BIN%" "%~dp0start.js" --background >>"%~dp0data\startup.log" 2>&1
if "%TUI%"=="0" goto plain
"%BUN_BIN%" "%~dp0monitor-opentui.mjs" --start
if errorlevel 1 goto tui_failed
exit /b 0

:plain
echo The OpenTUI dashboard is not installed; using the plain text dashboard.
echo Run install.cmd once to install it.
"%NODE_BIN%" "%~dp0monitor.js"
exit /b 0

:tui_failed
echo.
echo The OpenTUI dashboard could not start; using the plain text dashboard.
"%NODE_BIN%" "%~dp0monitor.js"
exit /b 0

:background
"%NODE_BIN%" "%~dp0start.js" --background
if errorlevel 1 goto failed
exit /b 0

:needinstall
echo Run install.cmd once before starting the adapter.
pause
exit /b 1

:route64_missing
echo Route64 channels are enabled, but no tunnel is configured yet.
echo Run setup-route64.cmd with your own Route64 WireGuard configuration, then try again.
echo To start without channels instead, run: setup-route64.cmd --disable
pause
exit /b 1

:incomplete
echo server.js is missing. Run this from the complete adapter folder.
pause
exit /b 1

:failed
echo Could not start the adapter. Run install.cmd once, then try again.
pause
exit /b 1
