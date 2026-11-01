$targets = Get-CimInstance Win32_Process -Filter "Name='python.exe'" | Where-Object { $_.CommandLine -like '*api_v2*' }
foreach ($t in $targets) {
  try { Stop-Process -Id $t.ProcessId -Force -ErrorAction Stop; Write-Output ("KILLED " + $t.ProcessId) } catch { Write-Output ("FAIL " + $t.ProcessId + " " + $_.Exception.Message) }
}
Start-Sleep -Seconds 2
Get-Process python -ErrorAction SilentlyContinue | Select-Object Id,StartTime | Format-Table -AutoSize
