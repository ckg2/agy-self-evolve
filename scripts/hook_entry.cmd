@echo off
setlocal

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
  set /p NODE_BIN=<"%DATA_DIR%\node_path.txt"
)
if defined NODE_BIN (
  if exist "%NODE_BIN%" goto :run_node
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
  "%LOCALAPPDATA%\Programs\nodejs\node.exe"
  "%USERPROFILE%\.volta\bin\node.exe"
  "%APPDATA%\nvm\current\node.exe"
  "%NVM_SYMLINK%\node.exe"
) do (
  if not "%%~P"=="" (
    if exist "%%~P" (
      set "NODE_BIN=%%~P"
      goto :run_node
    )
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

:run_node
cd /d "%ROOT_DIR%"
"%NODE_BIN%" "%SCRIPT_DIR%run_hook.mjs" %*
exit /b %ERRORLEVEL%
