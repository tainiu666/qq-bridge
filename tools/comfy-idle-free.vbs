' ComfyIdleFree —— 空闲时把 ComfyUI 的模型缓存还给系统。0 = 隐藏窗口。
Set sh = CreateObject("WScript.Shell")
py = "C:\Users\TaiNiu\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe"
cmd = """" & py & """ """ & "E:\qq-bridge\tools\comfy_ctl.py" & """ daemon --idle 300 --floor 2500"
sh.Run cmd, 0, False
