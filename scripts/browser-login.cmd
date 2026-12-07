@echo off
chcp 65001 >nul
cd /d E:\qq-bridge
set SITE=%~1
if "%SITE%"=="" set SITE=douyin
"C:\Users\TaiNiu\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe" scripts\browser-login.mjs %SITE%
pause