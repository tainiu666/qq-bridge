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
node = ResolveNode(sh)
sh.CurrentDirectory = root
sh.Run """" & node & """ scripts\restart-all.mjs --with-dsh --trigger=task", 0, False

' ---- resolve node dynamically (2026-12-08): no hard-coded user profile ----
Function ResolveNode(shl)
  Dim fso, bases(1), base, fld, p
  Set fso = CreateObject("Scripting.FileSystemObject")
  ResolveNode = "node.exe"
  bases(0) = shl.ExpandEnvironmentStrings("%USERPROFILE%") & "\.dsh\dsh-runtimes"
  bases(1) = shl.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\dsh\dsh-runtimes"
  For Each base In bases
    p = base & "\dsh-primary-runtime\dependencies\node\bin\node.exe"
    If fso.FileExists(p) Then
      ResolveNode = p
      Exit Function
    End If
    If fso.FolderExists(base) Then
      For Each fld In fso.GetFolder(base).SubFolders
        p = fld.Path & "\dependencies\node\bin\node.exe"
        If fso.FileExists(p) Then
          ResolveNode = p
          Exit Function
        End If
      Next
    End If
  Next
  p = "C:\Users\TaiNiu\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
  If fso.FileExists(p) Then ResolveNode = p
End Function