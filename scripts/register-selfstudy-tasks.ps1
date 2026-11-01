$ErrorActionPreference = 'Stop'
$root = 'E:/qq-bridge'
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew

# 旧版任务（固定时刻 + 脚本内部补随机等待）清掉：那个长睡的 powershell 会被 0xC000013A 杀掉
foreach ($n in @('QQBridge-SelfStudy-1340','QQBridge-SelfStudy-2040','QQBridge-SelfStudy-M','QQBridge-SelfStudy-A','QQBridge-SelfStudy-Watchdog')) {
  try { Unregister-ScheduledTask -TaskName $n -Confirm:$false -ErrorAction Stop; Write-Output ('removed ' + $n) } catch {}
}

# 随机交给触发器自带的 -RandomDelay：任务在窗口内随机时刻启动，脚本一启动就发唤醒，秒退。
$defs = @(
  @{ Name = 'QQBridge-SelfStudy-M'; At = '09:00'; Slot = 'morning';   Delay = (New-TimeSpan -Hours 4 -Minutes 30) },
  @{ Name = 'QQBridge-SelfStudy-A'; At = '13:30'; Slot = 'afternoon'; Delay = (New-TimeSpan -Hours 5 -Minutes 45) }
)
foreach ($d in $defs) {
  $arg = '-NoProfile -ExecutionPolicy Bypass -File E:\qq-bridge\scripts\selfstudy-random.ps1 -Slot ' + $d.Slot
  $act = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arg
  $trg = New-ScheduledTaskTrigger -Daily -At $d.At -RandomDelay $d.Delay
  Register-ScheduledTask -TaskName $d.Name -Action $act -Trigger $trg -Settings $settings -Force | Out-Null
}

# 看门狗：晚上 21:30 检查今天有没有自习过，没有就补一轮
$wact = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '-NoProfile -ExecutionPolicy Bypass -File E:\qq-bridge\scripts\selfstudy-watchdog.ps1'
$wtrg = New-ScheduledTaskTrigger -Daily -At '21:30'
Register-ScheduledTask -TaskName 'QQBridge-SelfStudy-Watchdog' -Action $wact -Trigger $wtrg -Settings $settings -Force | Out-Null

Get-ScheduledTask -TaskName 'QQBridge-SelfStudy-*' | ForEach-Object {
  $i = $_ | Get-ScheduledTaskInfo
  '{0} | {1} | next={2} | last={3} | res={4}' -f $_.TaskName, $_.State, $i.NextRunTime, $i.LastRunTime, $i.LastTaskResult
}
