$ErrorActionPreference='Continue'
[Console]::OutputEncoding=[Text.Encoding]::UTF8
$procs = Get-Process -Name node -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "*SnowLuma*" }
if ($procs) {
  foreach ($p in $procs) { "STOP PID=$($p.Id)"; Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 3
} else { "SnowLuma 未在运行" }
Start-Process -FilePath "E:\SnowLuma\start-patched.cmd" -WorkingDirectory "E:\SnowLuma" -WindowStyle Hidden
Start-Sleep -Seconds 16
$l = Get-NetTCPConnection -LocalPort 3001 -State Listen -ErrorAction SilentlyContinue
if ($l) { "LISTEN3001 PID=$($l[0].OwningProcess)" } else { "3001 NOT LISTENING" }
Get-Process -Name node -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "*SnowLuma*" } | ForEach-Object { "SL NODE PID=$($_.Id) START=$($_.StartTime.ToString('HH:mm:ss'))" }
