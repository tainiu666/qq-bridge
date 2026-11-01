$ErrorActionPreference = 'Stop'
$act = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '-NoProfile -ExecutionPolicy Bypass -File E:\qq-bridge\scripts\selfstudy.ps1'
$set = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 10)
foreach ($t in @(@('QQBridge-SelfStudy-1340','13:40'), @('QQBridge-SelfStudy-2040','20:40'))) {
  $trg = New-ScheduledTaskTrigger -Daily -At $t[1]
  Register-ScheduledTask -TaskName $t[0] -Action $act -Trigger $trg -Settings $set -Force | Out-Null
  Write-Output ('OK ' + $t[0] + ' at ' + $t[1])
}
Get-ScheduledTask -TaskName 'QQBridge-SelfStudy-*' | Select-Object TaskName, State | Format-Table -AutoSize | Out-String