Option Explicit

Dim fs, shell, folder, launcher, powershell, command, arg, quiet, result
Set fs = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
folder = fs.GetParentFolderName(WScript.ScriptFullName)
launcher = fs.BuildPath(folder, "start-console.ps1")
powershell = shell.ExpandEnvironmentStrings("%SystemRoot%") & "\System32\WindowsPowerShell\v1.0\powershell.exe"
command = """" & powershell & """ -NoProfile -NonInteractive -ExecutionPolicy Bypass -File """ & launcher & """"
quiet = False

For Each arg In WScript.Arguments
  Select Case LCase(arg)
    Case "/probe", "--probe"
      command = command & " -ProbeOnly"
      quiet = True
    Case "/silent", "--silent", "/noopen", "--noopen"
      quiet = True
    Case Else
      WScript.Quit 2
  End Select
Next
If quiet Then command = command & " -NoOpen"

Function RunLauncher(cmd)
  On Error Resume Next
  RunLauncher = shell.Run(cmd, 0, True)
  If Err.Number <> 0 Then RunLauncher = 1
End Function

result = RunLauncher(command)
If result <> 0 And Not quiet Then
  MsgBox "The console could not start (exit " & result & ")." & vbCrLf & _
    fs.BuildPath(fs.GetParentFolderName(folder), "state\start-console.log"), _
    vbExclamation, "Small Fish Console"
End If
WScript.Quit result
