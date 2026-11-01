$ErrorActionPreference='Continue'
Set-Location 'E:\qq-bridge'
if (Test-Path 'state\guard.lock') { Remove-Item 'state\guard.lock' -Force }
Start-Process -FilePath 'C:\Users\TaiNiu\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe' -ArgumentList 'guard.mjs' -WorkingDirectory 'E:\qq-bridge' -WindowStyle Hidden
Start-Sleep -Seconds 14
Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -like '*qq-bridge*' } | Select-Object ProcessId, @{n='cmd';e={$_.CommandLine.Substring(0, [Math]::Min(90, $_.CommandLine.Length))}} | Format-Table -AutoSize