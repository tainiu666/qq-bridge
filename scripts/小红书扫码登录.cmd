@echo off
chcp 65001 >nul
cd /d E:\qq-bridge
echo.
echo  正在打开小红书登录窗口……
echo  登录完成后，直接把那个浏览器窗口关掉即可（不要点“退出登录”）。
echo.
"C:\Users\TaiNiu\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe" scripts\browser-login.mjs xiaohongshu
echo.
echo  窗口已关闭。登录态已写入 profile。
pause