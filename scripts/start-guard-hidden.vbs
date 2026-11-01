' 静默启动 qq-bridge 守护：窗口隐藏（0），不建控制台黑框
Dim sh
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "E:\qq-bridge"
sh.Run """C:\Users\TaiNiu\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"" guard.mjs", 0, False
