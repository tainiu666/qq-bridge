# vram-lib.ps1 —— VRAM Clean 逻辑层（CLI / GUI 共用）
# 只定义常量与函数，加载时不动任何东西。用法：. "$PSScriptRoot\vram-lib.ps1"

# ---------------------------------------------------------------- 常量
# 绝对不关：系统关键 / 显示驱动服务 / 当前宿主
$script:Blocked = @(
    'dwm','csrss','winlogon','wininit','services','lsass','smss','svchost','system','registry',
    'audiodg','explorer','sihost','textinputhost','fontdrvhost','conhost','dllhost','runtimebroker',
    'memory compression','memcompression','msmpeng','securityhealthservice',
    'nvcontainer','nvdisplay.container','nvspcaps64','nvspcaps','nvtelemetry',
    'deepseek harness','nvidia smi','powershell','windowsterminal'
)
# 允许被"可关清单"命中的程序（都是重开一次的代价）
$script:SafeClose = @(
    'chrome','msedge','firefox','brave','opera','vivaldi','360se','360chrome','qqbrowser','sogouexplorer',
    'wallpaper64','wallpaper32',
    'steamwebhelper','steam',
    'qq','wechat','weixin','tim','oopz','discord','telegram','kook','yy','yylogin','bilibili','cloudmusic',
    'msedgewebview2','wechatappex',
    'atk hub','armourycrate','armourycrateuser.session','icue','logi option+','logioptionsplus',
    'nvidia overlay','nvidia share','nvsphelper64',
    'potplayer','potplayermini64','obs64','obs','epicgameslauncher','galaxyclient','battle.net'
)

# ---------------------------------------------------------------- 日志通道
$script:LogSink = $null
function Log {
    param([string]$msg = '', [string]$color = '')
    if ($script:LogSink) { & $script:LogSink $msg $color; return }
    if ($color) { Write-Host $msg -ForegroundColor $color } else { Write-Host $msg }
}
function Set-LogSink($sb) { $script:LogSink = $sb }

# ---------------------------------------------------------------- 保留名单
$script:ToolDir  = $PSScriptRoot
$script:KeepFile = Join-Path $script:ToolDir 'vram-keep.txt'
$script:KeepList = New-Object System.Collections.ArrayList

$keepTemplate = @'
# VRAM Clean 保留名单 —— 写在这里的进程，工具永远不关（大小写都行，一行一个）
# 拿不准名字就用图形界面的列表看，或者 .\vram-clean.ps1 -List
# 改完存盘，GUI 点"刷新"生效。

# ---- 下面这些被注释掉，取消注释就是"保留" ----
# chrome
# msedge
# qq
# weixin
# steam
# wallpaper64
# flclash
# oopz
# discord
'@

function Initialize-Keep {
    if (-not (Test-Path -LiteralPath $script:KeepFile)) {
        try { Set-Content -LiteralPath $script:KeepFile -Value $keepTemplate -Encoding UTF8 } catch { }
    }
    $script:KeepList.Clear()
    if (Test-Path -LiteralPath $script:KeepFile) {
        foreach ($ln in (Get-Content -LiteralPath $script:KeepFile -ErrorAction SilentlyContinue)) {
            $t = ([string]$ln).Trim()
            if ($t -eq '' -or $t.StartsWith('#')) { continue }
            $null = $script:KeepList.Add($t.ToLower())
        }
    }
}
Initialize-Keep

function Get-KeepList { return @($script:KeepList) }

function Test-Keep([string]$name) {
    $low = ([string]$name).ToLower()
    foreach ($k in $script:KeepList) { if ($k -eq $low) { return $true } }
    return $false
}

function Add-Keep([string[]]$names) {
    $added = @()
    foreach ($n in $names) {
        $low = ([string]$n).Trim().ToLower()
        if ($low -eq '') { continue }
        if (Test-Keep $low) { continue }
        $null = $script:KeepList.Add($low)
        $added += $low
    }
    if ($added.Count -eq 0) { return @() }
    try {
        Add-Content -LiteralPath $script:KeepFile -Value ("`r`n# added " + (Get-Date -Format 'yyyy-MM-dd HH:mm') + "`r`n" + (($added) -join "`r`n")) -Encoding UTF8
        Log ('  已加入保留名单：' + ($added -join ', ')) 'Green'
    } catch { Log ('  写保留名单失败：' + $_.Exception.Message) 'Red' }
    return $added
}

function Remove-Keep([string]$name) {
    $low = ([string]$name).Trim().ToLower()
    if (-not (Test-Keep $low)) { return $false }
    $idx = -1
    for ($i = 0; $i -lt $script:KeepList.Count; $i++) { if ($script:KeepList[$i] -eq $low) { $idx = $i; break } }
    if ($idx -ge 0) { $script:KeepList.RemoveAt($idx) }
    try {
        $lines = @(Get-Content -LiteralPath $script:KeepFile -ErrorAction SilentlyContinue |
                   Where-Object { ([string]$_).Trim().ToLower() -ne $low })
        Set-Content -LiteralPath $script:KeepFile -Value $lines -Encoding UTF8
        Log ('  已移出保留名单：' + $low) 'Yellow'
        return $true
    } catch { Log ('  改保留名单失败：' + $_.Exception.Message) 'Red'; return $false }
}

# ---------------------------------------------------------------- 查询
function Test-Admin {
    try {
        $id = [Security.Principal.WindowsIdentity]::GetCurrent()
        return (New-Object Security.Principal.WindowsPrincipal($id)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    } catch { return $false }
}

function Get-GpuInfo {
    $o = [pscustomobject]@{ Name = 'GPU'; TotalMB = 0; UsedMB = 0; FreeMB = 0; Driver = '-' }
    if (Get-Command nvidia-smi -ErrorAction SilentlyContinue) {
        $line = (& nvidia-smi --query-gpu=name,memory.total,memory.used,memory.free,driver_version --format=csv,noheader,nounits 2>$null | Select-Object -First 1)
        if ($line) {
            $p = $line -split ',\s*'
            if ($p.Count -ge 5) {
                $o.Name = $p[0].Trim()
                $o.TotalMB = [int]$p[1]
                $o.UsedMB = [int]$p[2]
                $o.FreeMB = [int]$p[3]
                $o.Driver = $p[4].Trim()
                return $o
            }
        }
    }
    $vc = Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue |
          Where-Object { $_.Name -match 'NVIDIA|Radeon|Intel' } | Select-Object -First 1
    if ($vc) { $o.Name = $vc.Name }
    try {
        $s = (Get-Counter '\GPU Adapter Memory(*)\Dedicated Usage' -MaxSamples 1 -ErrorAction Stop).CounterSamples |
             Sort-Object CookedValue -Descending | Select-Object -First 1
        if ($s) { $o.UsedMB = [int]($s.CookedValue / 1MB) }
    } catch { }
    return $o
}

function Get-VramProcs {
    param([int]$Top = 60)
    $gi = Get-GpuInfo
    $rows = New-Object System.Collections.ArrayList
    $bogus = New-Object System.Collections.ArrayList
    try {
        $samples = (Get-Counter '\GPU Process Memory(*)\Dedicated Usage' -MaxSamples 1 -ErrorAction Stop).CounterSamples
    } catch {
        return @{ Rows = @(); Bogus = @(); Error = $_.Exception.Message }
    }
    $agg = @{}
    foreach ($s in $samples) {
        if ($s.InstanceName -notmatch '^pid_(\d+)_') { continue }
        $procId = [int]$Matches[1]
        $mb = [math]::Round($s.CookedValue / 1MB)
        if ($mb -le 0) { continue }
        if ($agg.ContainsKey($procId)) { $agg[$procId] = $agg[$procId] + $mb } else { $agg[$procId] = $mb }
    }
    foreach ($k in $agg.Keys) {
        $mb = $agg[$k]
        $name = '(exited)'
        try { $name = (Get-Process -Id $k -ErrorAction Stop).ProcessName } catch { $name = '(exited)' }
        $low = ([string]$name).ToLower()
        # 计数异常判定：单个进程报的显存不可能超过整块卡"当前已用"
        $cap = $gi.UsedMB + 64
        if ($gi.TotalMB -gt 0 -and $cap -gt $gi.TotalMB) { $cap = $gi.TotalMB }
        if ($gi.TotalMB -gt 0 -and $mb -gt $cap) {
            $null = $bogus.Add([pscustomobject]@{ PID = $k; Name = $name; MB = [int]$mb })
            continue
        }
        $tag = 'other'
        if ($script:Blocked -contains $low) { $tag = 'system' }
        elseif (Test-Keep $low) { $tag = 'keep' }
        elseif ($script:SafeClose -contains $low) { $tag = 'closable' }
        $null = $rows.Add([pscustomobject]@{ PID = $k; Name = $name; MB = [int]$mb; Tag = $tag })
    }
    $sorted = @($rows | Sort-Object MB -Descending | Select-Object -First $Top)
    return @{ Rows = $sorted; Bogus = @($bogus); Error = '' }
}

function Get-ClosePlan {
    param([int]$MinMB = 0)
    $r = Get-VramProcs -Top 200
    $cand = @($r.Rows | Where-Object { $_.Tag -eq 'closable' })
    $agg = @{}
    foreach ($c in $cand) {
        $k = ([string]$c.Name).ToLower()
        if (-not $agg.ContainsKey($k)) { $agg[$k] = 0 }
        $agg[$k] = $agg[$k] + $c.MB
    }
    $list = New-Object System.Collections.ArrayList
    $i = 0
    foreach ($k in ($agg.Keys | Sort-Object { $agg[$_] } -Descending)) {
        $mb = $agg[$k]
        if ($mb -lt $MinMB) { continue }
        $i++
        $null = $list.Add([pscustomobject]@{ Index = $i; Name = $k; MB = [int]$mb })
    }
    return @($list)
}

# ---------------------------------------------------------------- 动作
function Invoke-ComfyFree {
    $ok = $false
    $body = '{"unload_models":true,"free_memory":true}'
    foreach ($url in @('http://127.0.0.1:8188/free', 'http://127.0.0.1:8188/api/free')) {
        try {
            $resp = Invoke-WebRequest -Uri $url -Method Post -Body $body -ContentType 'application/json' -TimeoutSec 6 -UseBasicParsing -ErrorAction Stop
            if ($resp.StatusCode -ge 200 -and $resp.StatusCode -lt 300) {
                Log ('  [OK] ComfyUI 已卸载模型并释放缓存 -> ' + $url) 'Green'
                $ok = $true
                break
            }
        } catch { }
    }
    if (-not $ok) { Log '  [--] 8188 上没有 ComfyUI，跳过' 'DarkGray' }
    return $ok
}

function Invoke-Plan {
    param([string[]]$Names, [switch]$Hard)
    foreach ($name in $Names) {
        $low = ([string]$name).ToLower()
        if ($script:Blocked -contains $low) { Log ('  拒绝关闭系统/驱动进程：' + $name) 'Red'; continue }
        if (Test-Keep $low) { Log ('  保留名单命中，跳过：' + $name) 'DarkCyan'; continue }
        $procs = @(Get-Process -Name $low -ErrorAction SilentlyContinue)
        if ($procs.Count -eq 0) { Log ('  没在跑：' + $name) 'DarkGray'; continue }
        $win = $procs | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
        if ($win) {
            $null = $win.CloseMainWindow()
            if ($win.WaitForExit(6000)) { Log ('  关闭 ' + $name + '  OK') 'Green' }
            elseif ($Hard) {
                try { $win | Stop-Process -Force -ErrorAction Stop; Log ('  强杀 ' + $name) 'Yellow' }
                catch { Log ('  关闭失败 ' + $name) 'Red' }
            } else { Log ('  ' + $name + ' 没响应（未强杀）') 'DarkYellow' }
        } else {
            if ($Hard) {
                try { $procs | Stop-Process -Force -ErrorAction Stop; Log ('  结束无窗口进程 ' + $name) 'Green' }
                catch { Log ('  结束失败 ' + $name) 'Red' }
            } else { Log ('  跳过 ' + $name + '：没有主窗口') 'DarkGray' }
        }
    }
}

function Invoke-DwmRestart {
    $before = (Get-GpuInfo).UsedMB
    $dwm = Get-Process -Name dwm -ErrorAction SilentlyContinue
    if (-not $dwm) { Log '  找不到 dwm.exe' 'Red'; return }
    Log '  结束 dwm.exe，系统会重建桌面合成器（黑闪 1~2 秒正常）' 'Yellow'
    try { $dwm | Stop-Process -Force -ErrorAction Stop }
    catch { Log ('  失败：' + $_.Exception.Message) 'Red'; return }
    Start-Sleep -Seconds 3
    if (Get-Process -Name dwm -ErrorAction SilentlyContinue) { Log '  [OK] dwm 已自动重启' 'Green' }
    else { Log '  [!!] dwm 没起来，Ctrl+Alt+Del 或注销重登' 'Red' }
    Start-Sleep -Seconds 2
    $after = (Get-GpuInfo).UsedMB
    Log ('  显存 {0} MB -> {1} MB  释放 {2} MB' -f $before, $after, ($before - $after)) 'Cyan'
}

function Invoke-Purge {
    param([switch]$DryRun, [switch]$NoCountdown)
    $dev = @(Get-PnpDevice -Class Display -PresentOnly -ErrorAction SilentlyContinue |
             Where-Object { $_.FriendlyName -match 'NVIDIA|Radeon|AMD|Intel' -and $_.Status -eq 'OK' })
    if ($dev.Count -eq 0) { Log '  没找到可用的显示适配器' 'Red'; return }
    $target = $dev | Where-Object { $_.FriendlyName -match 'NVIDIA' } | Select-Object -First 1
    if (-not $target) { $target = $dev[0] }
    Log ('  适配器   : ' + $target.FriendlyName)
    Log ('  Instance : ' + $target.InstanceId)
    if (Test-Admin) { Log '  权限     : 管理员 OK' 'Green' }
    else { Log '  权限     : 非管理员（要提权）' 'Yellow' }
    if ($DryRun) { Log '  [DryRun] 只演示' 'DarkYellow'; return }
    if (-not (Test-Admin)) { Log '  需要管理员权限' 'Red'; return }

    if (-not $NoCountdown) {
        for ($i = 3; $i -ge 1; $i--) { Log ('    ' + $i + ' ...') 'Yellow'; Start-Sleep -Seconds 1 }
    }

    $before = (Get-GpuInfo).UsedMB
    $wd = "Start-Sleep -Seconds 20; Enable-PnpDevice -InstanceId '$($target.InstanceId)' -Confirm:`$false -ErrorAction SilentlyContinue"
    $enc = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($wd))
    try { Start-Process powershell -ArgumentList '-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', $enc -WindowStyle Hidden -ErrorAction SilentlyContinue } catch { }

    try {
        Disable-PnpDevice -InstanceId $target.InstanceId -Confirm:$false -ErrorAction Stop
        Start-Sleep -Seconds 3
        Log '  适配器已禁用，显存分配已丢弃' 'Green'
    } catch {
        Log ('  禁用失败：' + $_.Exception.Message) 'Red'
    } finally {
        try { Enable-PnpDevice -InstanceId $target.InstanceId -Confirm:$false -ErrorAction Stop; Log '  适配器已重新启用' 'Green' }
        catch { Log '  重新启用失败，20 秒后兜底进程会再试' 'Red' }
    }
    Start-Sleep -Seconds 4
    $after = (Get-GpuInfo).UsedMB
    Log ('  显存 {0} MB -> {1} MB  释放 {2} MB' -f $before, $after, ($before - $after)) 'Cyan'
}
