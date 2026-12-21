# 先停守护和启动器，再停本项目启动的服务。端口仅用于诊断归属不明的监听者。
param([switch]$DryRun, [switch]$WithDsh, [switch]$ComfyOnly, [switch]$ListTargets, [switch]$Managed, [switch]$DshOnly)

[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'Stop'
if ($DshOnly -and (-not $WithDsh -or $ComfyOnly)) { throw 'DshOnly 需要 WithDsh 且不能与 ComfyOnly 同用' }
if (-not ($Managed -or $DryRun -or $ListTargets -or $ComfyOnly)) {
    $extra = @()
    if ($WithDsh) { $extra += '--with-dsh' }
    & node.exe (Join-Path $PSScriptRoot 'ops-worker.mjs') stop @extra
    exit $LASTEXITCODE
}
. (Join-Path $PSScriptRoot 'stop-targets.ps1')
$ErrorActionPreference = 'SilentlyContinue'
$killed = @{}
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$settings = Get-Content -LiteralPath (Join-Path $root 'config.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$ports = 3100, 15080, 9880, 9881, 3000, 3001, 5099, 8188
$consolePort = 0
if ([int]::TryParse("$($settings.consolePort)", [ref]$consolePort) -and $consolePort -gt 0 -and $consolePort -le 65535 -and $consolePort -ne 3100) {
    $ports = @($ports | Where-Object { $_ -ne 3100 }) + $consolePort
}
if ($ComfyOnly) { $ports = @(8188) }
if ($DshOnly) { $ports = @() }

$snowHome = $env:SNOWLUMA_HOME
if (-not $snowHome) { $snowHome = $settings.snowluma.homeDir }
if (-not $snowHome) { $snowHome = 'E:\SnowLuma' }
$snowHome = $snowHome.Replace('/', '\').TrimEnd('\')
$comfyRoot = 'F:\Comfy-Desktop\ComfyUI-Installs\ComfyUI\ComfyUI'
$guardRaw = "$(Get-Content -LiteralPath (Join-Path $root 'state\guard.lock') -Raw)".Trim()
if ($guardRaw.StartsWith('{')) { $guardRaw = ($guardRaw | ConvertFrom-Json).pid }
$stopContext = [pscustomobject]@{
    Me = $PID
    Root = $root
    GuardLockPid = [string]$guardRaw
    SnowNode = "$snowHome\node.exe"
    SnowEntry = "$snowHome\index.mjs"
    GsvPython = 'F:\tts\gsv\Scripts\python.exe'
    GsvEntry = 'F:\tts\GPT-SoVITS-main\api_v2.py'
    ComfyRoot = $comfyRoot
    ComfyPython = "$comfyRoot\.venv\Scripts\python.exe"
}

function Find-Targets {
    if ($DshOnly) { return }
    $processes = @(Get-CimInstance Win32_Process -ErrorAction Stop)
    Select-StopTargets -Processes $processes -Context $stopContext -ComfyOnly:$ComfyOnly
}

function Stop-VerifiedProcess($processInfo, [switch]$Dsh) {
    $current = Get-CimInstance Win32_Process -Filter ("ProcessId=$($processInfo.ProcessId)")
    if (-not $current -or $current.CreationDate -ne $processInfo.CreationDate) { return $false }
    $owned = if ($Dsh) { $current.Name -eq 'DeepSeek Harness.exe' -and $current.SessionId -eq $desktopSession } else {
        $order = Get-StopOrder -ProcessInfo $current -Context $stopContext
        $order -ge 0 -and (-not $ComfyOnly -or $order -eq 2)
    }
    if (-not $owned) { return $false }
    try {
        Stop-Process -Id $current.ProcessId -Force -ErrorAction Stop
        return $true
    } catch {
        Write-Warning ("停止 PID {0} 失败：{1}" -f $current.ProcessId, $_.Exception.Message)
        return $false
    }
}

if ($ListTargets) {
    ConvertTo-Json -InputObject @(Find-Targets | ForEach-Object ProcessId) -Compress
    exit 0
}

$dshTargets = @()
if ($WithDsh -and -not $ComfyOnly) {
    $desktopSession = [Diagnostics.Process]::GetCurrentProcess().SessionId
    $dshTargets = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'DeepSeek Harness.exe' -and $_.SessionId -eq $desktopSession })
}

if ($DryRun) {
    $targets = @(Find-Targets)
    foreach ($p in $targets) {
        Write-Output ("[dry] pid={0,-7} {1}" -f $p.ProcessId, $p.Name)
    }
    foreach ($p in $dshTargets) {
        Write-Output ("[dry] pid={0,-7} {1} (DSH)" -f $p.ProcessId, $p.Name)
    }
    Get-NetTCPConnection -State Listen | Where-Object { ($ports -contains $_.LocalPort) -and ($targets.ProcessId -notcontains $_.OwningProcess) } |
        ForEach-Object { Write-Output ("[skip] 端口 {0} 的监听进程 PID {1} 归属未确认" -f $_.LocalPort, $_.OwningProcess) }
    Write-Output ("--- dry run: 会终止 {0} 个进程（未执行）" -f ($targets.Count + $dshTargets.Count))
    exit 0
}

for ($round = 1; $round -le 3; $round++) {
    $targets = @(Find-Targets)
    if (-not $targets.Count) { break }
    foreach ($p in $targets) {
        if ((Stop-VerifiedProcess $p) -and -not $killed.ContainsKey($p.ProcessId)) {
            $killed[$p.ProcessId] = $p.Name
            Write-Output ("第{0}轮 killed pid={1} {2}" -f $round, $p.ProcessId, $p.Name)
        }
    }
    Start-Sleep -Milliseconds 900
}

foreach ($p in $dshTargets) {
    if (Stop-VerifiedProcess $p -Dsh) {
        $killed[$p.ProcessId] = $p.Name
        Write-Output ("killed DSH pid={0}" -f $p.ProcessId)
    }
}

$left = @(Find-Targets)
$dshLeft = @($dshTargets | Where-Object {
    $current = Get-CimInstance Win32_Process -Filter "ProcessId=$($_.ProcessId)"
    $current -and $current.CreationDate -eq $_.CreationDate -and $current.Name -eq 'DeepSeek Harness.exe'
})
if ($left.Count) {
    Write-Output ("--- 已终止 {0} 个，还剩 {1} 个：" -f $killed.Count, $left.Count)
    foreach ($p in $left) { Write-Output ("  pid={0} {1}" -f $p.ProcessId, $p.Name) }
} else {
    Write-Output ("--- 已停止 {0} 个已确认归属的进程" -f $killed.Count)
}

Write-Output '--- 端口检查'
foreach ($port in $ports) {
    $t = Get-NetTCPConnection -State Listen -LocalPort $port | Select-Object -First 1
    Write-Output ("{0} => {1}" -f $port, $(if ($t) { "STILL LISTENING (PID $($t.OwningProcess))" } else { 'closed' }))
}

$hiderLock = Join-Path $root 'state\hide-console.pid'
$hiderLockPid = 0
if (-not $DshOnly -and -not $ComfyOnly -and [int]::TryParse("$(Get-Content -LiteralPath $hiderLock -Raw)".Trim(), [ref]$hiderLockPid) -and $killed.ContainsKey($hiderLockPid)) {
    Remove-Item -LiteralPath $hiderLock -Force -ErrorAction SilentlyContinue
}
if ($WithDsh -and -not $ComfyOnly) {
    $dshLeft = @(Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe'" -ErrorAction Stop | Where-Object SessionId -eq $desktopSession)
}
$record = [ordered]@{at=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); stopped=$killed.Count; remaining=$left.Count; dshRemaining=$dshLeft.Count; withDsh=[bool]$WithDsh; dshOnly=[bool]$DshOnly}
$record | ConvertTo-Json -Compress | Add-Content -LiteralPath (Join-Path $root 'state/ops-stop.log') -Encoding UTF8
if ($left.Count -or $dshLeft.Count) { exit 1 }
exit 0
