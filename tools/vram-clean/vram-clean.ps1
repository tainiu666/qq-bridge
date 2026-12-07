<#
  VRAM Clean - CLI（逻辑在 vram-lib.ps1，GUI 共用同一套）
  ------------------------------------------------------------------
    .\vram-clean.ps1                    报告
    .\vram-clean.ps1 -Free              常驻推理服务卸模型
    .\vram-clean.ps1 -Pick              列清单勾选关闭
    .\vram-clean.ps1 -CloseSafe -Force  计划全关
    .\vram-clean.ps1 -RestartDwm        重启桌面合成器
    .\vram-clean.ps1 -Purge -Elevate    重置适配器（最彻底）
    .\vram-clean.ps1 -Watch 30          盯 30 秒
    .\vram-clean.ps1 -Purge -Force -Run "D:\Games\x\x.exe"
#>
[CmdletBinding()]
param(
    [switch]$Report,
    [switch]$Free,
    [string[]]$Close = @(),
    [switch]$CloseSafe,
    [switch]$RestartDwm,
    [switch]$Purge,
    [string]$Run,
    [int]$Watch = 0,
    [int]$ThresholdMB = 1200,
    [int]$MinMB = 0,
    [switch]$Pick,
    [string[]]$Keep = @(),
    [string[]]$KeepAdd = @(),
    [switch]$List,
    [switch]$DryRun,
    [switch]$Elevate,
    [switch]$Force,
    [switch]$Json
)

$ErrorActionPreference = 'Continue'
$ProgressPreference    = 'SilentlyContinue'

$libPath = Join-Path $PSScriptRoot 'vram-lib.ps1'
. $libPath

function Write-Head([string]$t) {
    Write-Host ''
    Write-Host ('== ' + $t + ' ' + ('-' * 46)) -ForegroundColor Cyan
}

function Show-Report {
    $gi = Get-GpuInfo
    Write-Head '显存总览'
    Write-Host ('  GPU   : ' + $gi.Name)
    Write-Host ('  驱动  : ' + $gi.Driver)
    if ($gi.TotalMB -gt 0) {
        $pct = [math]::Round($gi.UsedMB * 100.0 / $gi.TotalMB, 1)
        Write-Host ('  总量  : {0} MB' -f $gi.TotalMB)
        Write-Host ('  已用  : {0} MB  ({1}%)' -f $gi.UsedMB, $pct) -ForegroundColor Yellow
        Write-Host ('  空闲  : {0} MB' -f $gi.FreeMB) -ForegroundColor Green
    } else {
        Write-Host ('  已用  : {0} MB（无 nvidia-smi，PDH 估算）' -f $gi.UsedMB)
    }

    $r = Get-VramProcs -Top 18
    Write-Head '逐进程显存占用'
    if ($r.Rows.Count -eq 0) { Write-Host '  (没有数据)' -ForegroundColor DarkGray }
    foreach ($row in $r.Rows) {
        $tag = ''
        $color = 'Gray'
        if ($row.Tag -eq 'closable') { $tag = '  <- 可关'; $color = 'Yellow' }
        elseif ($row.Tag -eq 'keep') { $tag = '  [保留·不关]'; $color = 'DarkCyan' }
        elseif ($row.Tag -eq 'system') { $tag = '  [系统/驱动 别动]'; $color = 'DarkGray' }
        Write-Host ('{0,7} MB  pid {1,-6} {2,-24}{3}' -f $row.MB, $row.PID, $row.Name, $tag) -ForegroundColor $color
    }
    foreach ($b in $r.Bogus) {
        Write-Host ('     跳过  pid {0,-6} {1}  上报 {2} MB（超过整卡已用，驱动计数异常）' -f $b.PID, $b.Name, $b.MB) -ForegroundColor DarkYellow
    }

    $closable = @($r.Rows | Where-Object { $_.Tag -eq 'closable' })
    if ($closable.Count -gt 0) {
        $sum = ($closable | Measure-Object -Property MB -Sum).Sum
        $names = @($closable | ForEach-Object { $_.Name } | Select-Object -Unique)
        Write-Head '可回收'
        Write-Host ('  约 {0} MB：{1}' -f $sum, ($names -join ', ')) -ForegroundColor Yellow
        Write-Host '  挑着关   : .\vram-clean.ps1 -Pick'
        Write-Host '  全关     : .\vram-clean.ps1 -CloseSafe -Force'
        Write-Host '  只卸模型 : .\vram-clean.ps1 -Free'
        Write-Host '  桌面显存 : .\vram-clean.ps1 -RestartDwm'
        Write-Host '  整块清空 : .\vram-clean.ps1 -Purge -Elevate'
        Write-Host ('  保留名单 : ' + $script:KeepFile) -ForegroundColor DarkCyan
    }
    if ($Json) {
        $obj = [pscustomobject]@{
            gpu = $gi; closableMB = ($closable | Measure-Object -Property MB -Sum).Sum
            procs = $r.Rows | Select-Object PID, Name, MB, Tag
        }
        Write-Output ($obj | ConvertTo-Json -Depth 4)
    }
}

function Show-Plan {
    param([object[]]$Plan)
    $total = ($Plan | Measure-Object -Property MB -Sum).Sum
    Write-Head '可关清单（保留名单里的不会出现在这）'
    foreach ($p in $Plan) {
        Write-Host ('  [{0,2}] {1,-26} {2,6} MB' -f $p.Index, $p.Name, $p.MB) -ForegroundColor Yellow
    }
    Write-Host ('       合计 {0} MB' -f $total) -ForegroundColor DarkYellow
    if ($script:KeepList.Count -gt 0) {
        Write-Host ('       已保留：' + ($script:KeepList -join ', ')) -ForegroundColor DarkCyan
    }
}

function Show-KeepInfo {
    Write-Head '关闭策略'
    Write-Host '  允许"可关清单"命中：' -ForegroundColor Yellow
    Write-Host ('    ' + ($script:SafeClose -join ', '))
    Write-Host ''
    Write-Host '  永不关闭：' -ForegroundColor DarkGray
    Write-Host ('    ' + ($script:Blocked -join ', '))
    Write-Host ''
    Write-Host ('  保留名单文件：' + $script:KeepFile) -ForegroundColor Cyan
    if ($script:KeepList.Count -gt 0) { Write-Host ('    当前生效：' + ($script:KeepList -join ', ')) -ForegroundColor DarkCyan }
    else { Write-Host '    当前为空（编辑该文件写入进程名，或 -KeepAdd chrome）' -ForegroundColor DarkGray }
}

function Invoke-Pick {
    $plan = Get-ClosePlan -MinMB $MinMB
    if ($plan.Count -eq 0) { Write-Host '  没有可关的（要么本来就干净，要么都被保留名单挡住了）' -ForegroundColor DarkGray; return }
    Show-Plan -Plan $plan
    try { $ans = Read-Host '  输入要关的编号（逗号分隔，a=全关，直接回车=一个都不关）' }
    catch { $ans = [Console]::ReadLine() }
    if ([string]::IsNullOrWhiteSpace($ans)) { Write-Host '  好的，一个都不关' -ForegroundColor Green; return }
    $sel = @()
    if ($ans.Trim().ToLower() -eq 'a') {
        $sel = @($plan | ForEach-Object { $_.Name })
    } else {
        foreach ($tok in ($ans -split '[,，;\s]+')) {
            if ($tok -match '^\d+$') {
                $idx = [int]$tok
                $hit = $plan | Where-Object { $_.Index -eq $idx } | Select-Object -First 1
                if ($hit) { $sel += $hit.Name }
            }
        }
    }
    if ($sel.Count -eq 0) { Write-Host '  没识别到有效编号，什么都没做' -ForegroundColor DarkYellow; return }
    Invoke-Plan -Names $sel -Hard
}

function Invoke-RunGame {
    param([string]$Exe)
    if (-not (Test-Path -LiteralPath $Exe)) { Write-Host ('  找不到：' + $Exe) -ForegroundColor Red; return }
    Write-Head '启动前清理'
    $null = Invoke-ComfyFree
    Start-Sleep -Seconds 2
    $gi = Get-GpuInfo
    $r = Get-VramProcs -Top 5
    Write-Host ('  当前空闲 {0} MB，最大的几个占用方（不动它们）：' -f $gi.FreeMB) -ForegroundColor Cyan
    foreach ($row in $r.Rows) { Write-Host ('    {0,6} MB  {1}' -f $row.MB, $row.Name) -ForegroundColor DarkGray }
    $dir = Split-Path -Parent $Exe
    Start-Process -FilePath $Exe -WorkingDirectory $dir
    Write-Host ('  已启动：' + (Split-Path -Leaf $Exe)) -ForegroundColor Green
}

function Invoke-Watch {
    param([int]$Seconds)
    $deadline = $null
    if ($Seconds -gt 0) { $deadline = (Get-Date).AddSeconds($Seconds) }
    $gi0 = Get-GpuInfo
    $limit = $ThresholdMB
    if (-not $PSBoundParameters.ContainsKey('ThresholdMB') -and $gi0.TotalMB -gt 0) { $limit = [int]($gi0.TotalMB * 0.6) }
    Write-Host ('  阈值 {0} MB     Ctrl+C 结束' -f $limit) -ForegroundColor DarkGray
    $wasOver = $false
    while ($true) {
        if ($deadline -and (Get-Date) -gt $deadline) { break }
        $gi = Get-GpuInfo
        $pct = 0
        if ($gi.TotalMB -gt 0) { $pct = [math]::Round($gi.UsedMB * 100.0 / $gi.TotalMB) }
        $blocks = [int]($pct / 5)
        $bar = ('#' * $blocks) + ('.' * (20 - $blocks))
        $color = 'Green'
        if ($pct -ge 60) { $color = 'Yellow' }
        if ($pct -ge 85) { $color = 'Red' }
        Write-Host ('{0}  [{1}] {2,5} / {3} MB  空闲 {4,5} MB' -f (Get-Date -Format 'HH:mm:ss'), $bar, $gi.UsedMB, $gi.TotalMB, $gi.FreeMB) -ForegroundColor $color
        $over = $gi.UsedMB -gt $limit
        if ($over -and -not $wasOver) { Write-Host ('         ^ 越过阈值 ' + $limit + ' MB') -ForegroundColor DarkYellow }
        if (-not $over -and $wasOver) { Write-Host '         v 已回到阈值以下' -ForegroundColor DarkGreen }
        $wasOver = $over
        Start-Sleep -Seconds 2
    }
}

# ------------------------------------------------------------------ 入口
if ($Elevate -and -not (Test-Admin)) {
    $argsList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $PSCommandPath + '"'))
    foreach ($kv in $PSBoundParameters.GetEnumerator()) {
        if ($kv.Key -eq 'Elevate') { continue }
        if ($kv.Value -is [switch]) { if ($kv.Value.IsPresent) { $argsList += ('-' + $kv.Key) } }
        elseif ($kv.Value -is [array]) { $argsList += ('-' + $kv.Key); $argsList += (($kv.Value | ForEach-Object { '"' + $_ + '"' }) -join ' ') }
        else { $argsList += ('-' + $kv.Key); $argsList += ([string]$kv.Value) }
    }
    try { Start-Process powershell -Verb RunAs -ArgumentList $argsList -ErrorAction Stop; return }
    catch { Write-Host '  提权失败，请手动右键以管理员身份运行' -ForegroundColor Red }
}

Write-Host ''
Write-Host '  VRAM Clean  ·  tools\vram-clean' -ForegroundColor DarkCyan

if ($KeepAdd.Count -gt 0) { $null = Add-Keep $KeepAdd }
foreach ($k in $Keep) { if (-not (Test-Keep $k)) { $null = Add-Keep @($k) } }

$noAction = (-not $Free) -and (-not $CloseSafe) -and (-not $Pick) -and ($Close.Count -eq 0) -and
            (-not $RestartDwm) -and (-not $Purge) -and (-not $Run) -and (-not $List) -and
            ($KeepAdd.Count -eq 0) -and (-not $PSBoundParameters.ContainsKey('Watch'))

if ($List) { Show-KeepInfo }
if ($Report -or $noAction) { Show-Report }

if ($Free) { Write-Head '卸载常驻模型'; $null = Invoke-ComfyFree }
if ($CloseSafe) {
    $plan = Get-ClosePlan -MinMB $MinMB
    if ($plan.Count -eq 0) { Write-Host '  没有可关的' -ForegroundColor DarkGray }
    else {
        Show-Plan -Plan $plan
        if (-not $Force) { Write-Host '  上面只是计划，没动任何程序。要全关：-CloseSafe -Force；挑着关：-Pick' -ForegroundColor DarkYellow }
        else { Invoke-Plan -Names @($plan | ForEach-Object { $_.Name }) -Hard }
    }
}
if ($Pick) { Write-Head '挑着关'; Invoke-Pick }
if ($Close.Count -gt 0) { Write-Head '关闭指定进程'; Invoke-Plan -Names $Close -Hard:$Force }
if ($RestartDwm) { Write-Head '重启桌面组合器'; Invoke-DwmRestart }
if ($Purge) { Write-Head '重启显示适配器'; Invoke-Purge -DryRun:$DryRun -NoCountdown:$Force }
if ($Run) { Invoke-RunGame -Exe $Run }
if ($PSBoundParameters.ContainsKey('Watch')) { Write-Head '显存监控'; Invoke-Watch -Seconds $Watch }

if (-not $noAction -and -not $PSBoundParameters.ContainsKey('Watch')) {
    $gi = Get-GpuInfo
    Write-Head '收尾'
    Write-Host ('  现在：已用 {0} MB / {1} MB，空闲 {2} MB' -f $gi.UsedMB, $gi.TotalMB, $gi.FreeMB) -ForegroundColor Cyan
}
