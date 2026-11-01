$ErrorActionPreference = 'Stop'
$root = 'E:\qq-bridge'
$log = Join-Path $root 'state\selfstudy.log'
$tok = (Get-Content (Join-Path $root 'state\console-token') -Raw).Trim()
$body = '{"key":"group:780075412","reason":"selfstudy"}'
for ($i = 1; $i -le 3; $i++) {
  try {
    $r = Invoke-RestMethod -Uri 'http://127.0.0.1:3100/api/socialV2/wake' -Method Post -Headers @{ 'x-console-token' = $tok } -ContentType 'application/json' -Body $body -TimeoutSec 20
    "$(Get-Date -Format s) OK reason=$($r.reason) firstWake=$($r.firstWake)" | Out-File $log -Append -Encoding utf8
    exit 0
  } catch {
    if ($i -lt 3) { Start-Sleep -Seconds 20 } else {
      "$(Get-Date -Format s) FAIL $($_.Exception.Message)" | Out-File $log -Append -Encoding utf8
      exit 1
    }
  }
}