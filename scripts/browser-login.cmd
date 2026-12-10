@echo off
chcp 65001 >nul
cd /d E:\qq-bridge
set SITE=%~1
if "%SITE%"=="" set SITE=douyin
set NODE=%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe
if not exist "%NODE%" set NODE=node
"%NODE%" scripts\browser-login.mjs %SITE%
pause
