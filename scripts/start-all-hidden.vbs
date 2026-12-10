Dim sh, root, node
Set sh = CreateObject("WScript.Shell")
root = "E:\qq-bridge"
node = ResolveNode(sh)
sh.CurrentDirectory = root
sh.Run """" & node & """ scripts\start-all.mjs", 0, False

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