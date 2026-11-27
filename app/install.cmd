@echo off
setlocal EnableExtensions EnableDelayedExpansion
cd /d "%~dp0"

echo.
echo  OpenCode Adapter - installer
echo  ============================
echo.

set "NODE_VERSION=24.15.0"
set "OPENCODE_VERSION=2.4.2"
set "NODE_EXE="
set "NPM_EXE="
set "NODE_LABEL="
set "OC_EXE="
set "OC_VERSION="
set "OC_READY="
set "BUN_LABEL="
set "SYS_BUN_PATH="
rem Keep OpenCode's own log writes inside the temp folder while this script
rem probes the CLI; its normal state folder is untouched.
set "XDG_DATA_HOME=%TEMP%\opencode-adapter-probe"
if not exist "%XDG_DATA_HOME%" mkdir "%XDG_DATA_HOME%" >nul 2>nul

rem ---------- 1. Node.js 22 or newer ----------
set "SYS_NODE_VERSION="
for /f "delims=" %%v in ('node -p "process.versions.node" 2^>nul') do set "SYS_NODE_VERSION=%%v"
if not defined SYS_NODE_VERSION goto runtime_node
set "SYS_NODE_MAJOR="
for /f "delims=" %%m in ('node -p "process.versions.node.split(String.fromCharCode(46))[0]" 2^>nul') do set "SYS_NODE_MAJOR=%%m"
if not defined SYS_NODE_MAJOR goto runtime_node
if !SYS_NODE_MAJOR! LSS 22 goto old_node
set "NODE_EXE=node"
set "NPM_EXE=npm"
set "NODE_LABEL=Node.js !SYS_NODE_VERSION! already installed on this PC"
echo [1/4] Using the Node.js !SYS_NODE_VERSION! found on PATH.
goto opencode

:old_node
echo [1/4] Node.js !SYS_NODE_VERSION! is on PATH, but this adapter needs 22 or newer.

:runtime_node
if not exist "%~dp0node-runtime\node.exe" goto need_node
set "RT_NODE_VERSION="
call :probe "%~dp0node-runtime\node.exe" -p "process.versions.node"
set "RT_NODE_VERSION=!PROBE_OUT!"
set "RT_NODE_MAJOR="
call :probe "%~dp0node-runtime\node.exe" -p "process.versions.node.split(String.fromCharCode(46))[0]"
set "RT_NODE_MAJOR=!PROBE_OUT!"
if not defined RT_NODE_MAJOR goto need_node
if !RT_NODE_MAJOR! LSS 22 goto need_node
set NODE_EXE="%~dp0node-runtime\node.exe"
set NPM_EXE="%~dp0node-runtime\npm.cmd"
set "PATH=%~dp0node-runtime;%PATH%"
set "NODE_LABEL=Bundled Node.js !RT_NODE_VERSION! in node-runtime"
echo [1/4] Using the bundled Node.js !RT_NODE_VERSION! in node-runtime.
goto opencode

:need_node
echo [1/4] No Node.js 22 or newer found. Downloading the official portable build...
set "NODE_ZIP=%TEMP%\node-v%NODE_VERSION%-win-x64.zip"
if exist "%NODE_ZIP%" del /f /q "%NODE_ZIP%" >nul 2>nul
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ProgressPreference='SilentlyContinue'; [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; try { Invoke-WebRequest -UseBasicParsing -Uri 'https://nodejs.org/dist/v%NODE_VERSION%/node-v%NODE_VERSION%-win-x64.zip' -OutFile '%NODE_ZIP%' } catch { exit 1 }"
if errorlevel 1 goto download_fail
echo       Verifying the archive against nodejs.org SHASUMS256.txt...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ProgressPreference='SilentlyContinue'; try { $s=(Invoke-WebRequest -UseBasicParsing -Uri 'https://nodejs.org/dist/v%NODE_VERSION%/SHASUMS256.txt').Content } catch { exit 1 }; ($s -split [string][char]10 | ForEach-Object { $_.Trim() } | Where-Object { $_ -match 'node-v%NODE_VERSION%-win-x64\.zip$' } | ForEach-Object { ($_ -split ' ')[0] } | Select-Object -First 1)" > "%TEMP%\node-want.txt" 2>nul
set "WANT="
for /f "usebackq delims=" %%w in ("%TEMP%\node-want.txt") do if not defined WANT set "WANT=%%w"
set "GOT="
for /f "delims=" %%h in ('powershell -NoProfile -ExecutionPolicy Bypass -Command "(Get-FileHash -Algorithm SHA256 -LiteralPath '%NODE_ZIP%').Hash.ToLower()" 2^>nul') do set "GOT=%%h"
if not defined WANT goto hash_fail
if not defined GOT goto hash_fail
if /i not "!GOT!"=="!WANT!" goto hash_fail
echo       Checksum OK. Extracting into runtime...
if exist "%~dp0node-runtime-tmp" rmdir /s /q "%~dp0node-runtime-tmp" >nul 2>nul
powershell -NoProfile -ExecutionPolicy Bypass -Command "Expand-Archive -LiteralPath '%NODE_ZIP%' -DestinationPath '%~dp0node-runtime-tmp' -Force"
if errorlevel 1 goto extract_fail
if exist "%~dp0node-runtime" rmdir /s /q "%~dp0node-runtime" >nul 2>nul
mkdir "%~dp0node-runtime" >nul 2>nul
for /d %%d in ("%~dp0node-runtime-tmp\*") do robocopy "%%d" "%~dp0node-runtime" /E /MOVE /NFL /NDL /NJH /NJS /NP >nul
if errorlevel 8 goto extract_fail
rmdir /s /q "%~dp0node-runtime-tmp" >nul 2>nul
del /f /q "%NODE_ZIP%" >nul 2>nul
del /f /q "%TEMP%\node-want.txt" >nul 2>nul
if not exist "%~dp0node-runtime\node.exe" goto extract_fail
set NODE_EXE="%~dp0node-runtime\node.exe"
set NPM_EXE="%~dp0node-runtime\npm.cmd"
set "PATH=%~dp0node-runtime;%PATH%"
set "NODE_LABEL=Portable Node.js %NODE_VERSION% in node-runtime"
echo       Node.js %NODE_VERSION% is ready.

rem ---------- 2. OpenCode CLI (2.4.2 or newer) ----------
:opencode
rem A candidate is only reused when --version answers: an npm install whose
rem postinstall was skipped leaves a stub that Windows refuses to run, and that
rem stub used to be picked just because the file existed.
set "OC_EXE="
set "OC_TOO_OLD="
set "OC_STUB="
call :try_oc "%APPDATA%\npm\node_modules\@opencode\cli\bin\opencode.exe"
call :try_oc "%LOCALAPPDATA%\Programs\opencode\opencode.exe"
for /f "delims=" %%o in ('where opencode 2^>nul') do if not defined OC_READY call :try_oc "%%o"
if defined OC_READY echo [2/4] Using the OpenCode CLI !OC_VERSION! already installed.
if defined OC_READY goto deps
if defined OC_TOO_OLD echo [2/4] OpenCode !OC_OLD_VERSION! is older than %OPENCODE_VERSION%; installing @opencode/cli@%OPENCODE_VERSION%.
if defined OC_STUB echo [2/4] The OpenCode CLI found on this PC cannot run (an npm install never finished); reinstalling @opencode/cli@%OPENCODE_VERSION%.

:oc_install
call :check_space
if "!SPACE_OK!"=="0" goto oc_skip
echo [2/4] Installing the OpenCode CLI (@opencode/cli@%OPENCODE_VERSION%)...
call %NPM_EXE% install -g --prefix "%APPDATA%\npm" --ignore-scripts @opencode/cli@%OPENCODE_VERSION% --no-audit --no-fund
if errorlevel 1 goto oc_fail
set "OC_TARGET=%APPDATA%\npm\node_modules\@opencode\cli\bin\opencode.exe"
if not exist "%APPDATA%\npm\node_modules\@opencode\cli\bin" mkdir "%APPDATA%\npm\node_modules\@opencode\cli\bin" >nul 2>nul
call :copy_oc_binary
if not defined OC_READY goto oc_fail
echo       OpenCode "!OC_VERSION!" is ready.
goto deps

:oc_skip
set "LOW_SPACE=1"
echo       Skipping the OpenCode CLI install because of the free-space warning.
goto deps

rem ---------- 3. Dashboard packages ----------
:deps
if defined OPENCODE_FORCE_DEPS goto install_deps
set "HAVE_CORE="
if not exist "%~dp0node_modules\@opentui\core\package.json" goto install_deps
if exist "%~dp0node_modules\@opentui\core-win32-x64\package.json" set "HAVE_CORE=1"
if exist "%~dp0node_modules\@opentui\core-win32-arm64\package.json" set "HAVE_CORE=1"
if defined HAVE_CORE goto deps_ready

:install_deps
call :check_space
if "!SPACE_OK!"=="0" set "LOW_SPACE=1"
if "!SPACE_OK!"=="0" goto bun_step
echo [3/4] Installing the dashboard packages with npm...
call %NPM_EXE% ci --omit=dev --no-audit --no-fund
if not errorlevel 1 goto deps_ready
echo       npm ci did not finish; retrying with npm install...
call %NPM_EXE% install --omit=dev --no-audit --no-fund
if not errorlevel 1 goto deps_ready
where bun >nul 2>nul
if errorlevel 1 goto deps_fail
echo       npm did not finish; trying bun install...
bun install --production
if errorlevel 1 goto deps_fail

:deps_ready
if not exist "%~dp0node_modules\@opentui\core\package.json" goto deps_fail
echo       Dashboard packages are ready.

rem ---------- 4. Bun (the OpenTUI dashboard runtime) ----------
:bun_step
if defined LOW_SPACE goto bun_warn
for /f "delims=" %%b in ('where bun 2^>nul') do if not defined SYS_BUN_PATH set "SYS_BUN_PATH=%%b"
if not defined SYS_BUN_PATH goto local_bun
set "SYS_BUN_VERSION="
call :probe "!SYS_BUN_PATH!" --version
set "SYS_BUN_VERSION=!PROBE_OUT!"
"!SYS_BUN_PATH!" "%~dp0lib\bun-version.cjs" >nul 2>nul
if errorlevel 1 goto local_bun_old
set "BUN_LABEL=Bun !SYS_BUN_VERSION! already installed on this PC"
echo [4/4] Using the Bun !SYS_BUN_VERSION! found on PATH.
goto verify

:local_bun_old
echo [4/4] The Bun on PATH is older than 1.3.14; installing a local copy instead.

:local_bun
set "BUN_LOCAL="
call :try_local_bun "%~dp0node_modules\@oven\bun-windows-x64\bin\bun.exe"
call :try_local_bun "%~dp0node_modules\@oven\bun-windows-aarch64\bin\bun.exe"
call :try_local_bun "%~dp0node_modules\bun\bin\bun.exe"
if defined BUN_LOCAL goto local_bun_check
echo [4/4] Downloading a local Bun runtime for the dashboard...
call %NPM_EXE% install --no-save --ignore-scripts --no-audit --no-fund bun@1.4.4
call :try_local_bun "%~dp0node_modules\@oven\bun-windows-x64\bin\bun.exe"
call :try_local_bun "%~dp0node_modules\@oven\bun-windows-aarch64\bin\bun.exe"
call :try_local_bun "%~dp0node_modules\bun\bin\bun.exe"
if not defined BUN_LOCAL goto bun_warn

:local_bun_check
call :probe "!BUN_LOCAL!" --version
set "LOCAL_BUN_VERSION=!PROBE_OUT!"
set "BUN_LABEL=Bundled Bun !LOCAL_BUN_VERSION! in node_modules"
echo [4/4] Using the Bun !LOCAL_BUN_VERSION! runtime in node_modules.
goto verify

:try_local_bun
if defined BUN_LOCAL goto :eof
if not exist "%~1" goto :eof
"%~1" "%~dp0lib\bun-version.cjs" >nul 2>nul
if errorlevel 1 goto :eof
set "BUN_LOCAL=%~1"
goto :eof

:deps_fail
echo       WARNING: The dashboard packages could not be installed. The adapter
echo       will still run with the plain text dashboard; rerun install.cmd later.
goto bun_step

:bun_warn
echo       WARNING: Bun could not be installed. The adapter will still run,
echo       but start.cmd will use the plain text dashboard instead.

:verify
if not exist "%~dp0node_modules\@opentui\core\package.json" set "BUN_LABEL="
if not defined NODE_LABEL set "NODE_LABEL=%NODE_EXE%"
echo.
echo  Install finished.
echo   Node: !NODE_LABEL!
if defined OC_READY echo   OpenCode: !OC_VERSION!
if defined OC_READY echo   Path    : !OC_EXE!
if not defined OC_READY echo   OpenCode: NOT installed - the adapter cannot serve models without it
if defined BUN_LABEL echo   Bun : !BUN_LABEL!
if defined BUN_LABEL echo   Dashboard: OpenTUI
if not defined BUN_LABEL echo   Dashboard: plain text fallback - OpenTUI is not fully installed
echo.
echo  Next: double-click start.cmd
echo.
if not defined OC_READY goto oc_fail
if not "%~1"=="/auto" pause
exit /b 0

rem ---------- helpers ----------
:try_oc
if defined OC_READY goto :eof
if not exist "%~1" goto :eof
set "TRY_VERSION="
call :probe "%~1" --version
set "TRY_VERSION=!PROBE_OUT!"
if not defined TRY_VERSION (
  set "OC_STUB=1"
  goto :eof
)
%NODE_EXE% "%~dp0lib\version-check.cjs" "!TRY_VERSION!" >nul 2>nul
if errorlevel 2 (
  set "OC_STUB=1"
  goto :eof
)
if errorlevel 1 (
  set "OC_TOO_OLD=1"
  set "OC_OLD_VERSION=!TRY_VERSION!"
  goto :eof
)
set "OC_READY=1"
set "OC_EXE=%~1"
set "OC_VERSION=!TRY_VERSION!"
goto :eof

:copy_oc_binary
for %%p in (
  "%APPDATA%\npm\node_modules\@opencode\cli\node_modules\@opencode\cli-windows-x64\bin\opencode.exe"
  "%APPDATA%\npm\node_modules\@opencode\cli\node_modules\@opencode\cli-windows-arm64\bin\opencode.exe"
  "%APPDATA%\npm\node_modules\@opencode\cli\node_modules\@opencode\cli-windows-x64-baseline\bin\opencode.exe"
  "%APPDATA%\npm\node_modules\@opencode\cli-windows-x64\bin\opencode.exe"
  "%APPDATA%\npm\node_modules\@opencode\cli-windows-arm64\bin\opencode.exe"
  "%APPDATA%\npm\node_modules\@opencode\cli-windows-x64-baseline\bin\opencode.exe"
) do if not defined OC_READY if exist "%%~p" call :use_oc_binary "%%~p"
goto :eof

:use_oc_binary
del /f /q "%OC_TARGET%" >nul 2>nul
mklink /H "%OC_TARGET%" "%~1" >nul 2>nul
if errorlevel 1 copy /y "%~1" "%OC_TARGET%" >nul 2>nul
if not exist "%OC_TARGET%" goto :eof
set "OC_VERSION="
call :probe "%OC_TARGET%" --version
set "OC_VERSION=!PROBE_OUT!"
if not defined OC_VERSION goto :eof
%NODE_EXE% "%~dp0lib\version-check.cjs" "!OC_VERSION!" >nul 2>nul
if errorlevel 1 goto :eof
set "OC_READY=1"
set "OC_EXE=%OC_TARGET%"
goto :eof

:check_space
set "SPACE_OK=0"
set "FREE_MB="
for /f "delims=" %%f in ('powershell -NoProfile -Command "try { $n='%~d0'.TrimEnd(':'); [math]::Round((Get-PSDrive -Name $n).Free/1MB) } catch { -1 }" 2^>nul') do set "FREE_MB=%%f"
set "SPACE_OK=1"
if not defined FREE_MB goto :eof
if "!FREE_MB!"=="-1" goto :eof
if !FREE_MB! GEQ 1200 goto :eof
echo       WARNING: only !FREE_MB! MB free on %~d0.
echo       The OpenCode CLI and dashboard need about 1.2 GB while npm unpacks
echo       them. Free disk space ("npm cache clean --force" helps), then rerun
echo       install.cmd. Delete node_modules first if it exists.
set "SPACE_OK=0"
goto :eof

:download_fail
echo.
echo  ERROR: The Node.js download failed. Check the internet connection and
echo  run install.cmd again, or install Node.js 22+ from https://nodejs.org.
goto fail

:hash_fail
echo.
echo  ERROR: The downloaded Node.js archive did not match its official SHA256.
echo  Nothing was installed. Run install.cmd again.
if defined NODE_ZIP del /f /q "%NODE_ZIP%" >nul 2>nul
goto fail

:extract_fail
echo.
echo  ERROR: The Node.js archive could not be extracted. Run install.cmd again.
goto fail

:oc_fail
echo.
echo  ERROR: The OpenCode CLI could not be installed. Check the internet
echo  connection and run install.cmd again.
goto fail

:fail
echo.
pause
exit /b 1

:probe
set "PROBE_OUT="
"%~1" %2 %3 %4 > "%TEMP%\gw-probe.txt" 2>nul
for /f "usebackq delims=" %%v in ("%TEMP%\gw-probe.txt") do if not defined PROBE_OUT set "PROBE_OUT=%%v"
del /f /q "%TEMP%\gw-probe.txt" >nul 2>nul
goto :eof
