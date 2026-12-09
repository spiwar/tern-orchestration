@echo off
setlocal DisableDelayedExpansion
set "TERN_ORCH_SHIM_AGENT=%~n0"
"%~dp0_agent.cmd" %*
exit /b %errorlevel%
