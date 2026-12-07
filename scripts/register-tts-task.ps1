# 建 QQBridge-TTS 计划任务：直接拉起 GPT-SoVITS api_v2（不再经过 gsv-server.ps1 那个 while 守护）。
#
# 为什么换掉守护：gsv-server.ps1 用 Tee-Object 写日志，多实例撞锁会静默失败，
# 而且它自己一旦卡在某个分支，15080 就永远起不来、还不报错。计划任务由服务端直接
# CreateProcess，脱离任何 shell 的进程树，起一次就一直在。
#
# 为什么是 wscript + run-hidden.vbs + start-tts.cmd：
#   任务动作直接写 cmd.exe 会真的开出控制台窗口（模型加载几十秒，黑框就一直在），
#   这就是爸爸说的「黑框一直闪」。run-hidden.vbs 用 WScript.Shell.Run(cmd, 0, False)，
#   窗口样式 0 = 完全不显示。真正的命令塞进 start-tts.cmd，避免在 wscript 参数里
#   套三层引号（试过，引号被加重成 """"F:\...，极难维护）。
$ErrorActionPreference = 'Stop'
$me   = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$wrap = 'E:\qq-bridge\scripts\run-hidden.vbs'
$cmd  = 'E:\qq-bridge\scripts\start-tts.cmd'
$arg  = '//B //Nologo "' + $wrap + '" "' + $cmd + '"'

$act = New-ScheduledTaskAction -Execute 'C:\Windows\System32\wscript.exe' -Argument $arg -WorkingDirectory 'E:\qq-bridge'
$pr  = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited
$set = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName 'QQBridge-TTS' -Action $act -Principal $pr -Settings $set -Description '手动：拉起 GPT-SoVITS api_v2（15080，语音克隆，隐藏窗口）' -Force | Out-Null
Write-Output ('QQBridge-TTS -> ' + (Get-ScheduledTask -TaskName 'QQBridge-TTS').State)
Write-Output ('action: wscript ' + $arg)

# 先清掉可能卡住的旧实例
Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'api_v2\.py|gsv-server\.ps1' } | ForEach-Object {
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    Write-Output ('killed ' + $_.ProcessId)
}
