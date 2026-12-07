# 注册 QQBridge-HideConsole：把「藏黑框」的守护放进计划任务里跑。
#
# 为什么不用 start-all 直接 spawn：从 start-all（本身由任务调度器启动）再 spawn 的
# powershell 会被连带结束——启动瞬间就消失，连脚本第一行都没执行到（.pid 与 boot 日志
# 都不产生），而同样的命令在交互式前台跑就完全正常。放到计划任务里，进程父级是
# 任务调度服务，谁退出都不影响它。
$ErrorActionPreference = 'Stop'
$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$inner = '//B //Nologo "E:\qq-bridge\scripts\run-hidden.vbs" "pwsh.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File E:\qq-bridge\scripts\hide-console-watch.ps1"'
$act = New-ScheduledTaskAction -Execute 'C:\Windows\System32\wscript.exe' -Argument $inner -WorkingDirectory 'E:\qq-bridge'
$pr = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited
$set = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName 'QQBridge-HideConsole' -Action $act -Principal $pr -Settings $set -Description '手动：常驻隐藏 SnowLuma 的控制台窗口' -Force | Out-Null
Write-Output ('QQBridge-HideConsole -> ' + (Get-ScheduledTask -TaskName 'QQBridge-HideConsole').State)
