@echo off
rem Manual start with guard: keeps the bridge alive, auto-syncs the DSH port,
rem restarts it after a crash. Close this window to stop both.
chcp 65001 >nul
cd /d "%~dp0"
set "NODE=C:\Users\TaiNiu\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
if not exist "%NODE%" set "NODE=E:\SnowLuma-v2.1.1-win-x64\node.exe"
if not exist "%NODE%" set "NODE=node"
echo Using Node: %NODE%
echo Starting guard (bridge + auto restart). Logs: %~dp0state\guard.log / bridge.log
"%NODE%" guard.mjs
echo.
echo Guard exited. Press any key to close.
pause >nul
