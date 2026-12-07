# 建两个「手动」计划任务：QQBridge-Start / QQBridge-Stop。
# 为什么要走计划任务：双击快捷方式启动的进程，是我们（Explorer / wscript / node）这条进程树的后代，
# 树一收工它们就跟着死。计划任务由 Task Scheduler 服务直接创建进程，不在任何 shell 的树里，
# 所以启动完就一直在，跟手动双击 .exe 一样稳。
$ErrorActionPreference = 'Stop'
$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name

function New-Manual($name, $vbs, $desc) {
    $act = New-ScheduledTaskAction -Execute 'C:\Windows\System32\wscript.exe' -Argument ('//B //Nologo "' + $vbs + '"') -WorkingDirectory 'E:\qq-bridge'
    $pr = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited
    $set = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName $name -Action $act -Principal $pr -Settings $set -Description $desc -Force | Out-Null
    Write-Output ("{0} -> {1}" -f $name, (Get-ScheduledTask -TaskName $name).State)
}

New-Manual 'QQBridge-Start' 'E:\qq-bridge\scripts\start-all-hidden.vbs' '手动：一键启动 QQ 小肥鱼（隐藏，不弹黑框）'
New-Manual 'QQBridge-Stop' 'E:\qq-bridge\scripts\stop-all-hidden.vbs' '手动：一键关闭 QQ 小肥鱼的后续模块（SnowLuma 保留）'
# 重启 = 先 stop-all 再 start-all，但执行者必须是任务调度服务直接创建的进程：
# stop-all.ps1 会把 bridge.js / guard.mjs 全杀掉，住在里面的代码没机会跑完启动流程。
New-Manual 'QQBridge-Restart' 'E:\qq-bridge\scripts\restart-all-hidden.vbs' '手动：安全重启 QQ 小肥鱼全部服务（先停干净再按依赖序拉起）'
