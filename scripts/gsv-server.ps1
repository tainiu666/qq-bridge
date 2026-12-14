# GPT-SoVITS 推理服务守护：没在听 15080 就拉起来，挂了再拉。
# 用途：QQ 桥的语音引擎 engine=clone 依赖它（零样本声音克隆）。
#
# 2026-11-03 修：原来用 Start-Process -RedirectStandardOutput 起 api_v2，日志文件被上一次
# 的进程句柄占着时 Start-Process 会静默失败，15080 永远起不来。改成把重定向交给 cmd.exe。
#
# 2026-11-11 重写·修三处 P1（实测 19:40 同时出现两个 api_v2 抢 15080）：
#   ① 单实例锁的路径写成了 Join-Path $repo（=F:/tts/GPT-SoVITS-main），那个目录不存在，
#      Set-Content 被 $ErrorActionPreference='SilentlyContinue' 吃掉 → **锁从来没生效过**。
#      现在落在 E:/qq-bridge/state/，并且写不进去就大声退出，不装作有锁。
#   ② 原来「启动后固定等 25 秒」——模型加载常常超过 25 秒，下一轮循环看见端口还没通，
#      又起一个 api_v2，于是两个抢同一个端口。现在改成**轮询等到就绪（最多 90 秒）**。
#   ③ 起之前先看有没有 api_v2 进程已在跑：有就不再 spawn，避免 cmd.exe 那条路重复拉。
$ErrorActionPreference = 'SilentlyContinue'
$repo = 'F:/tts/GPT-SoVITS-main'
$log  = 'E:/qq-bridge/state/gsv-server.log'
function Say($m) { "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $m" | Tee-Object -FilePath $log -Append | Out-Null }

# ── 单实例锁（路径必须是桥接自己的 state/，不是 GPT-SoVITS 目录）───────────────
$lockFile = 'E:/qq-bridge/state/gsv-server.lock'
try {
  if (Test-Path $lockFile) {
    $oldPid = Get-Content $lockFile -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($oldPid -and ($oldPid -as [int])) {
      if (Get-Process -Id ([int]$oldPid) -ErrorAction SilentlyContinue) {
        Say "[gsv] 已有守护在跑（PID $oldPid），本实例退出"
        exit 0
      }
    }
  }
  Set-Content -Path $lockFile -Value $PID -Encoding ASCII -ErrorAction Stop
} catch {
  Say ("[gsv] 写不了单实例锁 " + $lockFile + "：" + $_.Exception.Message + " —— 为避免重复拉起，本实例退出")
  exit 1
}

$py = 'F:/tts/gsv/Scripts/python.exe'
$jaDict = 'E:/qq-bridge/state/voice-runtime/open_jtalk_dic_utf_8-1.11'
if (Test-Path (Join-Path $jaDict 'sys.dic')) { $env:OPEN_JTALK_DICT_DIR = $jaDict }

function Test-Port {
  try {
    $c = New-Object Net.Sockets.TcpClient
    $c.Connect('127.0.0.1', 15080)
    $ok = $c.Connected
    $c.Close()
    return $ok
  } catch { return $false }
}
function Get-ApiProc {
  $python = [regex]::Escape($py.Replace('/', '\'))
  $absoluteEntry = [regex]::Escape(($repo + '/api_v2.py').Replace('/', '\'))
  $entry = '(?:' + $absoluteEntry + '|(?:\.\\)?api_v2\.py)'
  $command = '^\s*"?' + $python + '"?\s+"?' + $entry + '"?(?:\s|$)'
  Get-CimInstance Win32_Process -Filter "Name='python.exe'" |
    Where-Object { $_.CommandLine -and $_.CommandLine.Replace('/', '\') -match $command }
}

while ($true) {
  if (-not (Test-Port)) {
    $procs = @(Get-ApiProc)
    if ($procs.Count -ge 1) {
      # 进程在加载中，等它绑端口，别再 spawn
      Start-Sleep -Seconds 5
      continue
    }
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $out = "E:/qq-bridge/state/gsv-$stamp.log"
    Say "[gsv] 15080 未在听且无 api_v2 进程，启动（日志 $out）"
    $argline = '/c "' + '"' + $py + '" api_v2.py -a 127.0.0.1 -p 15080 >> "' + $out + '" 2>&1' + '"'
    try { Start-Process -FilePath 'cmd.exe' -ArgumentList $argline -WorkingDirectory $repo -WindowStyle Hidden }
    catch { Say ("[gsv] 启动失败: " + $_.Exception.Message) }
    # 轮询等就绪（最多 90 秒），期间绝不再 spawn
    $ready = $false
    for ($i = 0; $i -lt 18; $i++) {
      Start-Sleep -Seconds 5
      if (Test-Port) { $ready = $true; break }
    }
    if ($ready) { Say '[gsv] 端口已就绪' } else { Say '[gsv] 90 秒后仍未监听，看最新的 gsv-*.log' }
  }
  Start-Sleep -Seconds 20
}
