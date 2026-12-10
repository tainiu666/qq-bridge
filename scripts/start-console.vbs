Option Explicit
' Small-Fish console launcher v2  (2026-12-08)
' Fix 1: probe with MSXML2.ServerXMLHTTP.  Plain MSXML2.XMLHTTP throws
'        "Access is denied" (0x80070005) on a 401 response, the error was
'        swallowed and read as "port dead", so the launcher ALWAYS fell back
'        to the lite console at 7799 and the full console at 3100 never opened.
' Fix 2: no "On Error GoTo 0" anywhere - the crash dialog pointed at that
'        line (run 41) with 800A0005 (invalid procedure call or argument).
' Fix 3: ASCII only, so the file survives being edited by UTF-8 tooling.

Dim sh

Function LogPath()
  LogPath = "E:\qq-bridge\state\start-console.log"
End Function

Sub Log(msg)
  Dim fso, f
  On Error Resume Next
  Set fso = CreateObject("Scripting.FileSystemObject")
  Set f = fso.OpenTextFile(LogPath(), 8, True)
  f.WriteLine Now & "  " & msg
  f.Close
  Err.Clear
End Sub

Function MakeHttp()
  Dim o
  On Error Resume Next
  Set o = CreateObject("MSXML2.ServerXMLHTTP.6.0")
  If Err.Number <> 0 Then
    Err.Clear
    Set o = CreateObject("MSXML2.ServerXMLHTTP.3.0")
  End If
  If Err.Number <> 0 Then
    Err.Clear
    Set o = CreateObject("MSXML2.XMLHTTP")
  End If
  Err.Clear
  Set MakeHttp = o
End Function

Function HttpStatus(u)
  Dim o, st
  HttpStatus = 0
  On Error Resume Next
  Set o = MakeHttp()
  If Not (o Is Nothing) Then
    o.setTimeouts 1200, 1200, 1800, 1800
    o.Open "GET", u, False
    o.Send
    Err.Clear
    st = o.Status
    If Err.Number = 0 Then HttpStatus = st
  End If
  Err.Clear
End Function

Dim code, url
On Error Resume Next
Set sh = CreateObject("WScript.Shell")

code = HttpStatus("http://127.0.0.1:3100/")
Log "probe 3100 -> " & code
If code = 200 Then
  sh.Run "http://127.0.0.1:3100/", 1, False
  Log "open full console 3100"
  WScript.Quit 0
End If
If code = 401 Then
  sh.Run "http://127.0.0.1:3100/", 1, False
  Log "open full console 3100 (token prompt expected)"
  WScript.Quit 0
End If

url = "http://127.0.0.1:7799/"
code = HttpStatus(url & "api/state")
Log "probe 7799 -> " & code
If code <> 200 Then
  sh.Run "schtasks.exe /run /tn QQBridge-Console", 0, False
  Log "7799 down, triggered QQBridge-Console"
  WScript.Sleep 2500
End If
sh.Run url, 1, False
Log "open lite console 7799"
