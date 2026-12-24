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
if "%TERN_EMOJI_WRAPPED%"=="1" goto forward
if defined TMUX goto forward
if defined STY goto forward
if defined ZELLIJ goto forward
if "%TERN_TSP%"=="0" goto forward
if not "%~1"=="acp" goto forward
set "session_agent="
set "skip_value="
set "positional="
:scan
shift /1
set "agent=%~1"
if not defined agent (
    set "agent=%session_agent%"
    goto decide
)
if "%agent:~0,8%"=="--typed=" (
    set "agent=%agent:~8%"
    goto scan_typed
)
if "%agent%"=="--typed" (
    set "agent=%~2"
    shift /1
    goto scan_typed
)
for %%O in (--resume --restore --fork) do if "%agent%"=="%%O" (
    set "session_agent=%~2"
    goto skip_value
)
for %%O in (--model --mode --prompt --add-dir --handoff --effort --orch-effort) do if "%agent%"=="%%O" goto skip_value
if "%agent:~0,1%"=="-" goto scan
goto decide

:scan_typed
shift /1
if [%1]==[] goto decide
set "targ=%~1"
if "%targ%"=="--" goto decide
if defined skip_value (
    set "skip_value="
    if not "%targ:~0,1%"=="-" goto scan_typed
)
for %%O in (-m --model --effort --mode -C --cwd -r --resume -c --config --add-dir --permission-mode --system-prompt --append-system-prompt) do if "%targ%"=="%%O" (
    set "skip_value=1"
    goto scan_typed
)
for /f "tokens=1 delims==" %%F in ("%targ%") do for %%A in (-p --print -h --help -v -V --version --acp --output-format --input-format --sdk-url) do if "%%F"=="%%A" goto forward
if "%targ:~0,1%"=="-" goto scan_typed
if not defined positional for %%A in (exec e acp mcp auth login logout config doctor update upgrade install uninstall plugin plugins completion completions setup-token app-server apply review cloud sandbox debug features init help version) do if /i "%targ%"=="%%A" goto forward
set "positional=1"
goto scan_typed

:skip_value
shift /1
goto scan

:decide
if not defined agent goto forward
if "%agent:~0,1%"=="-" goto forward
if defined TERN_ORCH_NO_WRAP_AGENTS for /f "tokens=1 delims=:" %%A in ("%agent%") do for %%B in (%TERN_ORCH_NO_WRAP_AGENTS%) do if /i "%%A"=="%%~B" goto excluded

:wrap
if not defined TERN_ORCH_BUN set "TERN_ORCH_BUN=%APPDATA%\npm\node_modules\bun\bin\bun.exe"
if not exist "%TERN_ORCH_BUN%" if "%TERN_ORCH_BUN%"=="%APPDATA%\npm\node_modules\bun\bin\bun.exe" set "TERN_ORCH_BUN=bun"
if not defined TERN_ORCH_CLI set "TERN_ORCH_CLI=%~dp0..\src\cli.ts"
"%TERN_ORCH_BUN%" run "%TERN_ORCH_CLI%" tsp-wrap -- "%TERN_ORCH_REAL_TERN%" %*
exit /b %errorlevel%

:excluded
if not defined TERN_EMOJI_BUN goto forward
if not defined TERN_EMOJI_PACK goto forward
if not defined TERN_EMOJI_LAUNCHER goto forward
if not exist "%TERN_EMOJI_LAUNCHER%" goto forward
"%TERN_EMOJI_BUN%" run "%TERN_EMOJI_LAUNCHER%" -- "%TERN_ORCH_REAL_TERN%" %*
exit /b %errorlevel%

:forward
"%TERN_ORCH_REAL_TERN%" %*
exit /b %errorlevel%
