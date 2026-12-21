Dim sh, cmd, low
Set sh = CreateObject("WScript.Shell")

If WScript.Arguments.Count = 0 Then
  WScript.Echo "usage: run-hidden.vbs <command line>"
  WScript.Quit 2
End If

cmd = WScript.Arguments(0)
Dim fso
Set fso = CreateObject("Scripting.FileSystemObject")
sh.CurrentDirectory = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))

'' .cmd / .bat cannot be started by CreateProcess directly: wrap with cmd /c
low = LCase(cmd)
If Right(low, 4) = ".cmd" Or Right(low, 4) = ".bat" Then
  cmd = "cmd /c """ & cmd & """"
End If

sh.Run cmd, 0, False
