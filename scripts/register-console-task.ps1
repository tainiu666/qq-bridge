# 注册 QQBridge-Console：小肥鱼控制台（网页 UI）常驻。
# 为什么用计划任务：控制台是「停止」按钮的发起者，它自己不能是被停止范围内的进程，
# 也不能因为父 shell 退出而被带走（从 shell 里 spawn 的子进程会随调用结束被杀）。
$ErrorActionPreference = 'Stop'
$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$node = 'C:\Users\TaiNiu\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
$inner = '//B //Nologo "E:\qq-bridge\scripts\run-hidden.vbs" "' + $node + ' E:\qq-bridge\scripts\console-ui.mjs"'
$act = New-ScheduledTaskAction -Execute 'C:\Windows\System32\wscript.exe' -Argument $inner -WorkingDirectory 'E:\qq-bridge'
$pr = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited
$set = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName 'QQBridge-Console' -Action $act -Principal $pr -Settings $set -Description '小肥鱼控制台网页（7799）' -Force | Out-Null
Write-Output ('QQBridge-Console -> ' + (Get-ScheduledTask -TaskName 'QQBridge-Console').State)
