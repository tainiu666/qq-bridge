Get-ScheduledTask -TaskName 'QQBridge-SelfStudy-*' -ErrorAction SilentlyContinue | ForEach-Object {
  $i = Get-ScheduledTaskInfo -TaskName $_.TaskName
  Write-Output ($_.TaskName + ' | ' + $_.State + ' | next=' + $i.NextRunTime + ' | last=' + $i.LastRunTime + ' | result=' + $i.LastTaskResult)
}
Write-Output ('now=' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))