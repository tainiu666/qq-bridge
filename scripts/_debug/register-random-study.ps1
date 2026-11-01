$ErrorActionPreference = 'Stop'
foreach ($n in @('QQBridge-SelfStudy-1340','QQBridge-SelfStudy-2040')) {
  try { Unregister-ScheduledTask -TaskName $n -Confirm:$false -ErrorAction Stop; Write-Output ('removed ' + $n) } catch { Write-Output ('skip ' + $n) }
}
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew
$defs = @(
  @{ Name = 'QQBridge-SelfStudy-M'; At = '09:00'; Slot = 'morning' },
  @{ Name = 'QQBridge-SelfStudy-A'; At = '13:30'; Slot = 'afternoon' }
)
foreach ($d in $defs) {
  $arg = '-NoProfile -ExecutionPolicy Bypass -File E:/qq-bridge/scripts/selfstudy-random.ps1 -Slot ' + $d.Slot
  $act = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arg
  $trg = New-ScheduledTaskTrigger -Daily -At $d.At
  Register-ScheduledTask -TaskName $d.Name -Action $act -Trigger $trg -Settings $settings -Force | Out-Null
  $t = Get-ScheduledTask -TaskName $d.Name
  $info = Get-ScheduledTaskInfo -TaskName $d.Name
  Write-Output ($d.Name + ' -> ' + $t.State + ' next=' + $info.NextRunTime)
}
