$ErrorActionPreference = 'Continue'
$root = 'E:/qq-bridge'
$node = 'C:/Users/TaiNiu/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node.exe'
Write-Output ('node exists: ' + (Test-Path $node))
Write-Output ('root exists: ' + (Test-Path $root))
$lock = 'E:/qq-bridge/state/guard.lock'
if (Test-Path $lock) { Remove-Item $lock -Force; Write-Output 'removed guard.lock' }
$exists = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*guard.mjs*' }
if ($exists) { Write-Output ('guard already running PID ' + $exists.ProcessId) }
else {
  Start-Process -FilePath $node -ArgumentList 'guard.mjs' -WorkingDirectory $root -WindowStyle Hidden
  Write-Output 'guard started'
}
Start-Sleep -Seconds 9
$b = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*bridge.js*' }
if ($b) { Write-Output ('bridge PID ' + $b.ProcessId) } else { Write-Output 'bridge NOT running' }
try { $r = Invoke-WebRequest -Uri 'http://127.0.0.1:3100/api/status' -TimeoutSec 6 -UseBasicParsing; Write-Output ('port 3100 ' + $r.StatusCode) } catch { Write-Output ('port 3100 ERR ' + $_.Exception.Message) }