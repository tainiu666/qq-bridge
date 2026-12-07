' 连 DSH 一起重启（完整重启）。
'
' 与 restart-all-hidden.vbs 的区别：
'   restart-all-hidden.vbs        → 只重启 QQ 那套 + ComfyUI，DSH 不动（日常用这个）
'   restart-all-with-dsh-hidden.vbs → 额外把 DSH 也停掉重启（界面会闪一下，当前 AI 会话会断）
'
' 什么时候才需要这个：
'   改了会话注册 / 预设指纹（isCurrentSession 的三重匹配：mode + sessionId + 策略指纹），
'   旧 sessionId 全部作废，光重启桥接没用，必须让 DSH 重新注册会话。
' 其他情况（只改 bridge.js / mcp-*.js / 画图参数）用普通那个就够了。
Dim sh, root, node
Set sh = CreateObject("WScript.Shell")
root = "E:\qq-bridge"
node = "C:\Users\TaiNiu\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
sh.CurrentDirectory = root
sh.Run """" & node & """ scripts\restart-all.mjs --with-dsh --trigger=task", 0, False
