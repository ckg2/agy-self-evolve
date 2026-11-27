@echo off
setlocal DisableDelayedExpansion

set "SCRIPT_DIR=%~dp0"
for %%I in ("%SCRIPT_DIR%..") do set "ROOT_DIR=%%~fI"

if defined PLUGIN_DATA (
  set "DATA_DIR=%PLUGIN_DATA%"
) else (
  if defined AGY_EVOLVE_DATA_DIR (
    set "DATA_DIR=%AGY_EVOLVE_DATA_DIR%"
  ) else (
    for %%N in ("%ROOT_DIR%") do set "DATA_DIR=%USERPROFILE%\.gemini\antigravity\plugin_data\%%~nxN"
  )
)

set "NODE_BIN="
if exist "%DATA_DIR%\node_path.txt" (
  for /f "usebackq delims=" %%L in ("%DATA_DIR%\node_path.txt") do (
    if not defined NODE_BIN set "NODE_BIN=%%L"
  )
)
if defined NODE_BIN (
  set "NODE_BIN=%NODE_BIN:"=%"
)
if defined NODE_BIN (
  if exist "%NODE_BIN%" goto :run_node
  set "BOM_OK="
  for %%S in (1 2 3) do (
    if not defined BOM_OK call :try_trim_prefix %%S
  )
  if defined BOM_OK goto :run_node
  set "NODE_BIN="
)

where node <nul >nul 2>nul
if not errorlevel 1 (
  set "NODE_BIN=node"
  goto :run_node
)

if "%AGY_EVOLVE_DISABLE_SYS_NODE_PROBE%"=="1" goto :no_node

for %%P in (
  "%ProgramFiles%\nodejs\node.exe"
  "%ProgramFiles(x86)%\nodejs\node.exe"
  "%LOCALAPPDATA%\Programs\nodejs\node.exe"
  "%USERPROFILE%\.volta\bin\node.exe"
  "%APPDATA%\nvm\current\node.exe"
) do (
  if not "%%~P"=="" (
    if exist "%%~P" (
      set "NODE_BIN=%%~P"
      goto :run_node
    )
  )
)

if defined NVM_SYMLINK (
  if exist "%NVM_SYMLINK%\node.exe" (
    set "NODE_BIN=%NVM_SYMLINK%\node.exe"
    goto :run_node
  )
)

:no_node
for %%A in (%*) do (
  if /I "%%~A"=="Stop" (
    echo {"decision":"stop"}
    exit /b 0
  )
)
echo {}
exit /b 0

:try_trim_prefix
call set "CAND=%%NODE_BIN:~%1%%"
if not defined CAND exit /b 0
set "CAND=%CAND:"=%"
if not defined CAND exit /b 0
if exist "%CAND%" (
  set "NODE_BIN=%CAND%"
  set "BOM_OK=1"
)
exit /b 0

:run_node
cd /d "%ROOT_DIR%"
"%NODE_BIN%" "%SCRIPT_DIR%run_hook.mjs" %*
exit /b %ERRORLEVEL%
