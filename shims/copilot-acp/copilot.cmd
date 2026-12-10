@echo off
setlocal DisableDelayedExpansion
if not defined TERN_ORCH_REAL_COPILOT exit /b 1
if defined TERN_ORCH_COPILOT_PATH set "PATH=%TERN_ORCH_COPILOT_PATH%"
if "%TERN_ORCH_COPILOT_BRIDGED%"=="1" goto forward
for %%A in (%*) do if "%%~A"=="--acp" goto bridge

:forward
"%TERN_ORCH_REAL_COPILOT%" %*
exit /b %errorlevel%

:bridge
if not defined TERN_ORCH_BUN set "TERN_ORCH_BUN=%APPDATA%\npm\node_modules\bun\bin\bun.exe"
if not exist "%TERN_ORCH_BUN%" if "%TERN_ORCH_BUN%"=="%APPDATA%\npm\node_modules\bun\bin\bun.exe" set "TERN_ORCH_BUN=bun"
if not defined TERN_ORCH_CLI set "TERN_ORCH_CLI=%~dp0..\..\src\cli.ts"
set "TERN_ORCH_COPILOT_BRIDGED=1"
"%TERN_ORCH_BUN%" run "%TERN_ORCH_CLI%" copilot-acp-bridge -- "%TERN_ORCH_REAL_COPILOT%" %*
exit /b %errorlevel%
