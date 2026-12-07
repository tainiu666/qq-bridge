Dim sh, root, node
Set sh = CreateObject("WScript.Shell")
root = "E:\qq-bridge"
node = "C:\Users\TaiNiu\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
sh.CurrentDirectory = root
sh.Run """" & node & """ scripts\restart-all.mjs --trigger=task", 0, False
