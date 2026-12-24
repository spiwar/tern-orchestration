@echo off
setlocal DisableDelayedExpansion
set "real_omp=%TERN_OMP_BIN%"
if defined real_omp goto ready
for /f "delims=" %%P in ('where.exe omp.exe 2^>nul') do (
    set "real_omp=%%P"
    goto ready
)
if exist "%LOCALAPPDATA%\Tern\omp\bin\omp.exe" set "real_omp=%LOCALAPPDATA%\Tern\omp\bin\omp.exe"
if not defined real_omp if exist "%USERPROFILE%\.bun\bin\omp.exe" set "real_omp=%USERPROFILE%\.bun\bin\omp.exe"
if not defined real_omp (
    >&2 echo omp: real executable not found
    exit /b 127
)

:ready
if "%TERN_ORCH_TSP_WRAPPED%"=="1" goto forward
if "%TERN_EMOJI_WRAPPED%"=="1" goto forward
if defined TMUX goto forward
if defined STY goto forward
if defined ZELLIJ goto forward
if "%TERN_TSP%"=="0" goto forward
if "%PI_TUI_NATIVE%"=="0" goto forward
if not defined TERN_PANE goto forward
set "emoji_wrap="
if defined TERN_ORCH_NO_WRAP_AGENTS for %%A in (%TERN_ORCH_NO_WRAP_AGENTS%) do if /i "%%~A"=="omp" goto excluded
goto interactive

:excluded
if not defined TERN_EMOJI_BUN goto forward
if not defined TERN_EMOJI_PACK goto forward
if not defined TERN_EMOJI_LAUNCHER goto forward
if not exist "%TERN_EMOJI_LAUNCHER%" goto forward
set "emoji_wrap=1"

:interactive
set "positional="
set "skip_value="

:scan
if [%1]==[] goto wrap
set "arg=%~1"
shift /1
if "%arg%"=="--" goto wrap
for /f "tokens=1 delims==" %%F in ("%arg%") do for %%A in (-p --print -h --help -v -V --version --export --alias --mode --output-schema --output-schema-mode) do if "%%F"=="%%A" goto forward
if defined skip_value (
    set "skip_value="
    if not "%arg:~0,1%"=="-" goto scan
)
for %%A in (--model --smol --slow --plan --preset --goal --prewalk-into --plan-yolo-into --provider --api-key --system-prompt --system-prompt-template --append-system-prompt --agent-name --profile --cwd --config --add-dir --resume -r --restore --fork --session-dir --session-id --models --tools --thinking --service-tier --hook --extension -e --skills --skill --only-mcp --spinner-interval --max-fps --motion --prepaint --max-time --warn-cost --max-cost --approval-mode --plugin-dir --effort) do if "%arg%"=="%%A" (
    set "skip_value=1"
    goto scan
)
if "%arg:~0,1%"=="-" goto scan
if not defined positional for %%A in (acp agents anonymize auth auth-broker auth-gateway bash bench browser-relay cleanse clip collab commit completions compress config debug dry-balance find gallery gc git grep grievances if-bench images install join login models mv play plugin predict ps read render render-system say search secrets session setup sh share shell size-bench skill spot ssh stats stream tiny-models token toks ttsr update usage wm-bench worktree zsh) do if "%arg%"=="%%A" goto forward
set "positional=1"
goto scan

:wrap
if defined emoji_wrap goto emoji
if not defined TERN_ORCH_BUN set "TERN_ORCH_BUN=%APPDATA%\npm\node_modules\bun\bin\bun.exe"
if not exist "%TERN_ORCH_BUN%" if "%TERN_ORCH_BUN%"=="%APPDATA%\npm\node_modules\bun\bin\bun.exe" set "TERN_ORCH_BUN=bun"
if not defined TERN_ORCH_CLI set "TERN_ORCH_CLI=%~dp0..\src\cli.ts"
if defined TERN_ORCH_OMP_ARGS goto wrap_omp_args
"%TERN_ORCH_BUN%" run "%TERN_ORCH_CLI%" tsp-wrap -- "%real_omp%" %*
exit /b %errorlevel%

:emoji
if defined TERN_ORCH_OMP_ARGS goto emoji_omp_args
"%TERN_EMOJI_BUN%" run "%TERN_EMOJI_LAUNCHER%" -- "%real_omp%" %*
exit /b %errorlevel%

:emoji_omp_args
"%TERN_EMOJI_BUN%" run "%TERN_EMOJI_LAUNCHER%" --omp-args -- "%real_omp%"
exit /b %errorlevel%

:forward
if defined TERN_ORCH_OMP_ARGS goto forward_omp_args
"%real_omp%" %*
exit /b %errorlevel%

:wrap_omp_args
"%TERN_ORCH_BUN%" run "%TERN_ORCH_CLI%" tsp-wrap --omp-args -- "%real_omp%"
exit /b %errorlevel%

:forward_omp_args
if not defined TERN_ORCH_BUN set "TERN_ORCH_BUN=bun"
"%TERN_ORCH_BUN%" run "%TERN_ORCH_CLI%" tsp-wrap --omp-args --omp-forward -- "%real_omp%"
exit /b %errorlevel%
