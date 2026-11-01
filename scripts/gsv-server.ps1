# GPT-SoVITS 推理服务守护：没在听 9880 就拉起来，挂了再拉。
# 用途：QQ 桥的语音引擎 engine=clone 依赖它（零样本声音克隆）。
$ErrorActionPreference = 'SilentlyContinue'
$repo = 'F:/tts/GPT-SoVITS-main'
$py = 'F:/tts/gsv/Scripts/python.exe'
$log = 'E:/qq-bridge/state/gsv-server.log'
function Say($m) { "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $m" | Tee-Object -FilePath $log -Append | Out-Null }

while ($true) {
  $busy = $false
  try {
    $c = New-Object Net.Sockets.TcpClient
    $c.Connect('127.0.0.1', 9880)
    if ($c.Connected) { $busy = $true; $c.Close() }
  } catch { }
  if (-not $busy) {
    Say '[gsv] 9880 未在听，启动 api_v2'
    Start-Process -FilePath $py -ArgumentList 'api_v2.py','-a','127.0.0.1','-p','9880' -WorkingDirectory $repo -WindowStyle Hidden -RedirectStandardOutput "E:/qq-bridge/state/gsv.out.log" -RedirectStandardError "E:/qq-bridge/state/gsv.err.log"
    Start-Sleep -Seconds 25
  }
  Start-Sleep -Seconds 30
}
