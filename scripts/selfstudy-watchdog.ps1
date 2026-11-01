$ErrorActionPreference = 'Continue'
$root = 'E:/qq-bridge'
$logFile = Join-Path $root 'state/selfstudy.log'
$today = (Get-Date -Format 'yyyy-MM-dd')

function Write-Log([string]$m) {
  $line = ('[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m)
  try { Add-Content -Path $logFile -Value $line -Encoding UTF8 } catch {}
}

# 兜底：今天一整天一条「自习触发」都没有（任务没跑 / 被杀 / 机器睡过），就在晚上补一轮。
$done = $false
try {
  if (Test-Path $logFile) {
    $done = [bool](Select-String -Path $logFile -Pattern ($today + '.*自习触发') -Quiet)
  }
} catch {}

if ($done) { Write-Log '看门狗：今天已经自习过，跳过'; exit 0 }
Write-Log '看门狗：今天还没有自习记录，补一轮'
& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'scripts/selfstudy-random.ps1') -Slot 'watchdog'
