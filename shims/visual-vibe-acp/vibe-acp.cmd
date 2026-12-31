@echo off
setlocal DisableDelayedExpansion
set "PATH=%TERN_ORCH_VISUAL_PATH%"
"%TERN_ORCH_BUN%" run "%TERN_ORCH_CLI%" visual-launch -- "%TERN_ORCH_VISUAL_EXE%" %*
exit /b %errorlevel%
