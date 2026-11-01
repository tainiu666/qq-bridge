$ErrorActionPreference='Stop'
$end = (Get-Date).AddMinutes(30)
$act = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '-NoProfile -ExecutionPolicy Bypass -File E:\qq-bridge\scripts\selfstudy-end.ps1'
$trg = New-ScheduledTaskTrigger -Once -At $end
$set = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName 'QQBridge-SelfStudyEnd' -Action $act -Trigger $trg -Settings $set -Force | Out-Null
$i = Get-ScheduledTaskInfo -TaskName 'QQBridge-SelfStudyEnd'
Write-Output ('END TASK reg ok next=' + $i.NextRunTime)
Unregister-ScheduledTask -TaskName 'QQBridge-SelfStudyEnd' -Confirm:$false
Write-Output 'END TASK removed ok'
