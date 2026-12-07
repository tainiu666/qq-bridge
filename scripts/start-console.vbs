Option Explicit
' Small-Fish console launcher: makes sure the UI server task is running, then opens the browser.
Dim sh, url, probe
Set sh = CreateObject("WScript.Shell")
url = "http://127.0.0.1:7799/"
probe = False
On Error Resume Next
Dim http
Set http = CreateObject("MSXML2.XMLHTTP")
http.Open "GET", url & "api/state", False
http.Send
If Err.Number = 0 Then
  If http.Status = 200 Then probe = True
End If
Err.Clear
On Error GoTo 0

If Not probe Then
  sh.Run "schtasks.exe /run /tn QQBridge-Console", 0, False
  WScript.Sleep 2500
End If
sh.Run url, 1, False
