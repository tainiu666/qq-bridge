' 静默启动 GPT-SoVITS 语音服务守护（gsv-server.ps1），窗口隐藏
Dim sh
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "E:\qq-bridge"
sh.Run "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File ""E:\qq-bridge\scripts\gsv-server.ps1""", 0, False
