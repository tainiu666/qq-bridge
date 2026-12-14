@echo off
rem GPT-SoVITS api_v2 launcher (hidden, called by QQBridge-TTS via run-hidden.vbs)
rem Port 15080: the OS dynamic port range on this box is 1024-15000, so an
rem outbound connection can squat 9880 and bind() then fails with WSAEACCES
rem (10013) "access denied". 15080 sits outside that range and stays free.
rem PYTHONUTF8/PYTHONIOENCODING: api_v2 prints Chinese into a redirected file;
rem with the default GBK encoding it raises "gbk codec cant encode", which the
rem bridge only sees as HTTP 400 tts failed -> silent fallback to edge voice.
setlocal
set PYTHONUTF8=1
set PYTHONIOENCODING=utf-8
if exist "E:\qq-bridge\state\voice-runtime\open_jtalk_dic_utf_8-1.11\sys.dic" set OPEN_JTALK_DICT_DIR=E:\qq-bridge\state\voice-runtime\open_jtalk_dic_utf_8-1.11
set TTS_PORT=15080
set LOG=E:\qq-bridge\state\gsv-task.log
cd /d F:\tts\GPT-SoVITS-main
if errorlevel 1 exit /b 3
set ATTEMPT=0
:retry
set /a ATTEMPT+=1
echo [%date% %time%] api_v2 attempt %ATTEMPT% on port %TTS_PORT% >> "%LOG%"
"F:\tts\gsv\Scripts\python.exe" api_v2.py -a 127.0.0.1 -p %TTS_PORT% >> "%LOG%" 2>&1
if %ATTEMPT% GEQ 3 goto done
echo [%date% %time%] api_v2 exited (rc=%errorlevel%), retry in 20s >> "%LOG%"
timeout /t 20 /nobreak >nul
goto retry
:done
echo [%date% %time%] api_v2 gave up after %ATTEMPT% attempts, see log above >> "%LOG%"
