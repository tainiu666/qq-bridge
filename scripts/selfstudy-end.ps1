$ErrorActionPreference = 'Continue'
$root = 'E:/qq-bridge'
$logFile = Join-Path $root 'state/selfstudy.log'

function Write-Log([string]$m) {
  $line = ('[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m)
  try { Add-Content -Path $logFile -Value $line -Encoding UTF8 } catch {}
}

Write-Log ('自习收尾 at ' + (Get-Date -Format 'HH:mm:ss'))
$tok = (Get-Content (Join-Path $root 'state/console-token') -Raw).Trim()
$body = '{"key":"group:780075412","reason":"selfstudyend"}'
for ($i = 1; $i -le 2; $i++) {
  try {
    $r = Invoke-RestMethod -Uri 'http://127.0.0.1:3100/api/socialV2/wake' -Method Post -Headers @{ 'x-console-token' = $tok } -ContentType 'application/json' -Body $body -TimeoutSec 25
    Write-Log ('收尾 OK reason=' + $r.reason)
    break
  } catch {
    Write-Log ('收尾 FAIL try' + $i + ' ' + $_.Exception.Message)
    if ($i -lt 2) { Start-Sleep -Seconds 15 }
  }
}
Unregister-ScheduledTask -TaskName 'QQBridge-SelfStudyEnd' -Confirm:$false -ErrorAction SilentlyContinue
