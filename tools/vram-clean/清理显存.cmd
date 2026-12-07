@echo off
setlocal
cd /d "%~dp0"
set "PS=powershell -NoProfile -ExecutionPolicy Bypass -File ""%~dp0vram-clean.ps1"""

if not "%~1"=="" (
    %PS% %*
    goto :done
)

:menu
cls
echo.
echo   VRAM Clean - free GPU memory before a game
echo   ==========================================
echo.
echo   [1] report       - who is eating VRAM right now
echo   [2] pick         - choose which apps to close  (recommended)
echo   [3] unload       - drop ComfyUI models only, close nothing
echo   [4] close all    - close every closable app (aggressive)
echo   [5] dwm          - restart desktop compositor (~1s black flash)
echo   [6] purge        - disable/enable GPU adapter (admin, deepest)
echo   [7] watch 60s    - live VRAM meter
echo   [8] keep list    - edit the do-not-touch list
echo   [0] exit
echo.
set "c="
set /p "c=choose: "
if "%c%"=="1" ( %PS% -Report & goto :pause )
if "%c%"=="2" ( %PS% -Report -Pick & goto :pause )
if "%c%"=="3" ( %PS% -Report -Free & goto :pause )
if "%c%"=="4" ( %PS% -Report -CloseSafe -Force & goto :pause )
if "%c%"=="5" ( %PS% -Report -RestartDwm & goto :pause )
if "%c%"=="6" ( %PS% -Purge -Elevate & goto :done )
if "%c%"=="7" ( %PS% -Watch 60 & goto :done )
if "%c%"=="8" ( start "" notepad "%~dp0vram-keep.txt" & goto :menu )
if "%c%"=="0" goto :done
goto :menu

:pause
echo.
pause
goto :menu

:done
endlocal
