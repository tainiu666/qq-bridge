# 注册 qq-bridge 守护为登录时自动启动的计划任务，并立即启动一次
$ErrorActionPreference = 'Stop'
$node = 'C:\Users\TaiNiu\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
$act = New-ScheduledTaskAction -Execute $node -Argument 'E:\qq-bridge\guard.mjs' -WorkingDirectory 'E:\qq-bridge'
$trg = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$set = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName 'QQBridgeGuard' -Action $act -Trigger $trg -Settings $set `
  -Description 'QQ <-> DSH bridge guard (auto-start at logon, keeps bridge alive)' -Force | Out-Null
Start-ScheduledTask -TaskName 'QQBridgeGuard'
Start-Sleep -Seconds 2
Get-ScheduledTask -TaskName 'QQBridgeGuard' | Select-Object TaskName, State | Format-Table -AutoSize | Out-String
