param([string]$Slot = 'morning', [switch]$DryRun)

$ErrorActionPreference = 'Stop'
$root = 'E:/qq-bridge'
$logFile = Join-Path $root 'state/selfstudy.log'

function Write-Log([string]$m) {
  $line = ('[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m)
  try { Add-Content -Path $logFile -Value $line -Encoding UTF8 } catch {}
}

# 这一版把「随机」交给计划任务触发器自带的 -RandomDelay（见 register-selfstudy-tasks.ps1），
# 脚本本身不再 Start-Sleep 几个小时 —— 之前那版一挂四五小时的 powershell 会被
# 0xC000013A（console close）干掉，随机时间还没到就死了，自习永远不发。
# 注意：只有真正要发唤醒时才写「自习触发」；DryRun 不能写，否则看门狗会以为今天已经学过。
if ($DryRun) {
  Write-Log ('DryRun 检查 slot=' + $Slot + ' at ' + (Get-Date -Format 'HH:mm:ss') + '（不发唤醒）')
} else {
  Write-Log ('自习触发 slot=' + $Slot + ' at ' + (Get-Date -Format 'HH:mm:ss'))
}

$tok = (Get-Content (Join-Path $root 'state/console-token') -Raw).Trim()
$body = '{"key":"group:780075412","reason":"selfstudy"}'

if ($DryRun) {
  Write-Log ('DryRun：token 长度=' + $tok.Length + '，body=' + $body + '（未真正调用）')
  Write-Output ('DRYRUN ok tokenLen=' + $tok.Length)
  exit 0
}

$ok = $false
for ($i = 1; $i -le 3; $i++) {
  try {
    $r = Invoke-RestMethod -Uri 'http://127.0.0.1:3100/api/socialV2/wake' -Method Post -Headers @{ 'x-console-token' = $tok } -ContentType 'application/json' -Body $body -TimeoutSec 25
    Write-Log ('OK reason=' + $r.reason + ' firstWake=' + $r.firstWake + ' slot=' + $Slot)
    $ok = $true
    break
  } catch {
    Write-Log ('FAIL try' + $i + ' slot=' + $Slot + ' ' + $_.Exception.Message)
    if ($i -lt 3) { Start-Sleep -Seconds 20 }
  }
}
if (-not $ok) { Write-Log ('开始唤醒失败，本轮放弃 slot=' + $Slot); exit 1 }

# 收尾（30 分钟后）改用一次性计划任务触发，不再让本进程挂着睡半小时：
# 即便这段 powershell 被谁干掉，收尾照样会来。
try {
  $end = (Get-Date).AddMinutes(30)
  $act = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '-NoProfile -ExecutionPolicy Bypass -File E:\qq-bridge\scripts\selfstudy-end.ps1'
  $trg = New-ScheduledTaskTrigger -Once -At $end
  $set = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew
  Register-ScheduledTask -TaskName 'QQBridge-SelfStudyEnd' -Action $act -Trigger $trg -Settings $set -Force | Out-Null
  Write-Log ('已排收尾 ' + $end.ToString('yyyy-MM-dd HH:mm') + '（任务 QQBridge-SelfStudyEnd）')
} catch {
  Write-Log ('排收尾失败：' + $_.Exception.Message)
}

Write-Output 'OK'
