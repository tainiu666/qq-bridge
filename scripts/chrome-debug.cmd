@echo off
chcp 65001 >nul
setlocal
REM ── 让大肥鱼借用你日常 Chrome 的登录态去刷站 ──────────────────────────────
REM Chrome 137+ 不允许用「默认 user-data-dir」开远程调试端口，所以这里用目录联接
REM (junction) 换个路径指向同一个数据目录——登录态、书签、扩展全在，路径名不同而已。
REM
REM 注意：同一份数据目录同时只能有一个 Chrome 实例。跑这个之前会先把现有 Chrome 关掉，
REM       再打开时用 junction 路径，标签页会自动恢复。
set PORT=9222
set "CHROME=C:\Program Files\Google\Chrome\Application\chrome.exe"
set "UD=%LOCALAPPDATA%\Google\Chrome\User Data"
set "SHARE=%USERPROFILE%\chrome-share"

if not exist "%CHROME%" (
  echo 找不到 Chrome：%CHROME%
  pause & exit /b 1
)
if not exist "%UD%" (
  echo 找不到 Chrome 数据目录：%UD%
  pause & exit /b 1
)

echo [1/3] 关闭现有 Chrome...
taskkill /IM chrome.exe /F >nul 2>&1
timeout /t 2 /nobreak >nul

echo [2/3] 准备目录联接 %SHARE%
if exist "%SHARE%" (
  echo      已存在，跳过
) else (
  mklink /J "%SHARE%" "%UD%" >nul
  if errorlevel 1 (
    echo      建联接失败，请用管理员权限再试一次
    pause & exit /b 1
  )
  echo      已创建
)

echo [3/3] 启动 Chrome（调试端口 %PORT%）...
start "" "%CHROME%" --remote-debugging-port=%PORT% --user-data-dir="%SHARE%"

echo.
echo 完成。这个 Chrome 里的登录态大肥鱼可以直接用。
echo 关闭本窗口不影响，Chrome 关掉后调试端口就没了。
echo 想验证：浏览器打开 http://127.0.0.1:%PORT%/json/version 能出 JSON 就对了。
pause
