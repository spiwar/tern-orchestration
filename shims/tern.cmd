@echo off
setlocal DisableDelayedExpansion
if not defined TERN_ORCH_REAL_TERN set "TERN_ORCH_REAL_TERN=%LOCALAPPDATA%\Programs\Tern\tern.com"
if not exist "%TERN_ORCH_REAL_TERN%" if "%TERN_ORCH_REAL_TERN%"=="%LOCALAPPDATA%\Programs\Tern\tern.com" (
    for %%A in (tern.com tern.exe) do if not "%%~$PATH:A"=="" (
        set "TERN_ORCH_REAL_TERN=%%~$PATH:A"
        goto ready
    )
)
:ready
if "%TERN_ORCH_TSP_WRAPPED%"=="1" goto forward
if "%TERN_TSP%"=="0" goto forward
if not "%~1"=="acp" goto forward
set "session_agent="
:scan
shift /1
set "agent=%~1"
if not defined agent (
    set "agent=%session_agent%"
    goto decide
)
if "%agent%"=="--typed" (
    set "agent=%~2"
    goto decide
)
for %%O in (--resume --restore --fork) do if "%agent%"=="%%O" (
    set "session_agent=%~2"
    goto skip_value
)
for %%O in (--model --mode --prompt --add-dir --handoff --effort) do if "%agent%"=="%%O" goto skip_value
if "%agent:~0,1%"=="-" goto scan
goto decide

:skip_value
shift /1
goto scan

:decide
if not defined agent goto forward
if "%agent:~0,1%"=="-" goto forward
if defined TERN_ORCH_NO_WRAP_AGENTS for /f "tokens=1 delims=:" %%A in ("%agent%") do for %%B in (%TERN_ORCH_NO_WRAP_AGENTS%) do if /i "%%A"=="%%~B" goto forward

:wrap
if not defined TERN_ORCH_BUN set "TERN_ORCH_BUN=%APPDATA%\npm\node_modules\bun\bin\bun.exe"
if not exist "%TERN_ORCH_BUN%" if "%TERN_ORCH_BUN%"=="%APPDATA%\npm\node_modules\bun\bin\bun.exe" set "TERN_ORCH_BUN=bun"
if not defined TERN_ORCH_CLI set "TERN_ORCH_CLI=%~dp0..\src\cli.ts"
"%TERN_ORCH_BUN%" run "%TERN_ORCH_CLI%" tsp-wrap -- "%TERN_ORCH_REAL_TERN%" %*
exit /b %errorlevel%

:forward
"%TERN_ORCH_REAL_TERN%" %*
exit /b %errorlevel%
