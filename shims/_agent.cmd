@echo off
setlocal DisableDelayedExpansion
if "%TERN_ORCH_TSP_WRAPPED%"=="1" goto forward
if "%TERN_TSP%"=="0" goto forward
if not defined TERN_PANE if not defined TERN_ACP goto forward
if defined TERN_ORCH_NO_WRAP_AGENTS for %%A in (%TERN_ORCH_NO_WRAP_AGENTS%) do if /i "%TERN_ORCH_SHIM_AGENT%"=="%%~A" goto forward

set "positional="
:scan
if [%1]==[] goto wrap
set "arg=%~1"
shift /1
if "%arg%"=="--" goto wrap
for /f "tokens=1 delims==" %%F in ("%arg%") do for %%A in (-p --print -h --help -v -V --version --acp --output-format --input-format --sdk-url) do if "%%F"=="%%A" goto forward
if "%arg:~0,1%"=="-" goto scan
if not defined positional for %%A in (exec e acp mcp auth login logout config doctor update upgrade install uninstall plugin plugins completion completions setup-token app-server apply review cloud sandbox debug features init help version) do if /i "%arg%"=="%%A" goto forward
set "positional=1"
goto scan

:wrap
"%~dp0tern.cmd" acp %TERN_ORCH_SHIM_AGENT% %*
exit /b %errorlevel%

:forward
if not defined PATHEXT set "PATHEXT=.COM;.EXE;.BAT;.CMD"
for %%S in ("%~dp0.") do for /f "delims=" %%A in ('where.exe "%TERN_ORCH_SHIM_AGENT%" 2^>nul') do for %%D in ("%%~dpA.") do (
    if /i not "%%~fD"=="%%~fS" (
        set "REAL_AGENT=%%A"
        goto launch
    )
)
if /i "%TERN_ORCH_SHIM_AGENT%"=="codex" if exist "%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe" (
    set "REAL_AGENT=%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe"
    goto launch
)
if /i "%TERN_ORCH_SHIM_AGENT%"=="agy" if exist "%LOCALAPPDATA%\agy\bin\agy.exe" (
    set "REAL_AGENT=%LOCALAPPDATA%\agy\bin\agy.exe"
    goto launch
)
if /i "%TERN_ORCH_SHIM_AGENT%"=="copilot" if exist "%LOCALAPPDATA%\Programs\Microsoft VS Code\bin\copilot-shim\copilot.exe" (
    set "REAL_AGENT=%LOCALAPPDATA%\Programs\Microsoft VS Code\bin\copilot-shim\copilot.exe"
    goto launch
)
if not defined TERN_ORCH_BUN set "TERN_ORCH_BUN=%APPDATA%\npm\node_modules\bun\bin\bun.exe"
if not exist "%TERN_ORCH_BUN%" if "%TERN_ORCH_BUN%"=="%APPDATA%\npm\node_modules\bun\bin\bun.exe" set "TERN_ORCH_BUN=bun"
if not defined TERN_ORCH_CLI set "TERN_ORCH_CLI=%~dp0..\src\cli.ts"
"%TERN_ORCH_BUN%" run "%TERN_ORCH_CLI%" agent-cli %TERN_ORCH_SHIM_AGENT% %*
exit /b %errorlevel%

:launch
"%REAL_AGENT%" %*
exit /b %errorlevel%
