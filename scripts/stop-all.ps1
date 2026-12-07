# 先停守护和启动器，再停本项目启动的服务。端口仅用于诊断归属不明的监听者。
param([switch]$DryRun, [switch]$WithDsh, [switch]$ComfyOnly, [switch]$ListTargets)

[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'SilentlyContinue'
$me = $PID
$killed = @{}
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$settings = Get-Content -LiteralPath (Join-Path $root 'config.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$ports = 3100, 15080, 9880, 9881, 3000, 3001, 5099, 8188
$consolePort = 0
if ([int]::TryParse("$($settings.consolePort)", [ref]$consolePort) -and $consolePort -gt 0 -and $consolePort -le 65535 -and $consolePort -ne 3100) {
    $ports = @($ports | Where-Object { $_ -ne 3100 }) + $consolePort
}
if ($ComfyOnly) { $ports = @(8188) }

$snowHome = $env:SNOWLUMA_HOME
if (-not $snowHome) { $snowHome = $settings.snowluma.homeDir }
if (-not $snowHome) { $snowHome = 'E:\SnowLuma' }
$snowHome = $snowHome.Replace('/', '\').TrimEnd('\')
$snowNode = "$snowHome\node.exe"
$snowEntry = "$snowHome\index.mjs"
$comfyRoot = 'F:\Comfy-Desktop\ComfyUI-Installs\ComfyUI\ComfyUI'
$comfyPython = "$comfyRoot\.venv\Scripts\python.exe"
$gsvPython = 'F:\tts\gsv\Scripts\python.exe'
$gsvEntry = 'F:\tts\GPT-SoVITS-main\api_v2.py'
$guardLockPid = "$(Get-Content -LiteralPath (Join-Path $root 'state\guard.lock') -Raw)".Trim()

function Get-StopOrder($processInfo) {
    if ($processInfo.ProcessId -eq $me -or -not $processInfo.CommandLine) { return -1 }
    $command = $processInfo.CommandLine.Replace('/', '\')
    $exe = "$($processInfo.ExecutablePath)".Replace('/', '\')
    $tokens = @([regex]::Matches($command, '"[^"]*"|[^\s"]+') | ForEach-Object { $_.Value.Trim('"') })
    $entry = $tokens | Select-Object -Skip 1 | Where-Object { $_ -notlike '-*' } | Select-Object -First 1
    switch ($processInfo.Name) {
        'node.exe' {
            if ($entry -in @("$root\guard.mjs")) { return 0 }
            if ($entry -in @('guard.mjs', '.\guard.mjs') -and [string]$processInfo.ProcessId -eq $guardLockPid) { return 0 }
            if ($entry -eq "$root\src\bridge.js") { return 1 }
            if ($entry -eq $snowEntry -or ($exe -eq $snowNode -and $entry -in @('index.mjs', '.\index.mjs'))) { return 3 }
        }
        { $_ -in @('powershell.exe', 'pwsh.exe') } {
            if ($command -match ('(?i)\s-File\s+"?' + [regex]::Escape("$root\scripts\") + '(?:gsv-server|hide-console-watch)\.ps1(?=[\s"]|$)')) { return 0 }
        }
        'cmd.exe' {
            if ($command -match ('(?i)\s\\[ck]\s+"{0,2}' + [regex]::Escape("$root\") + '(?:start\.bat|scripts\\start-tts\.cmd)(?=[\s"]|$)')) { return 0 }
        }
        { $_ -in @('python.exe', 'pythonw.exe') } {
            if ($entry -eq "$root\scripts\asr-multi-server.py") { return 1 }
            # LoRA 常驻建表（2026-12-03 起由「启动全部」拉起，不再走计划任务）
            if ($entry -eq "$root\tools\lora_watch.py") { return 0 }
            if ($gsvPython -in @($exe, $tokens[0]) -and $entry -in @($gsvEntry, 'api_v2.py', '.\api_v2.py')) { return 1 }
            if ($comfyPython -in @($exe, $tokens[0]) -and $entry -in @("$comfyRoot\main.py", 'ComfyUI\main.py', '.\ComfyUI\main.py')) { return 2 }
        }
    }
    return -1
}

function Find-Targets {
    $targets = foreach ($p in Get-CimInstance Win32_Process -ErrorAction Stop) {
        $order = Get-StopOrder $p
        if ($order -ge 0 -and (-not $ComfyOnly -or $order -eq 2)) { [pscustomobject]@{ Order = $order; Process = $p } }
    }
    return $targets | Sort-Object Order | ForEach-Object { $_.Process }
}

function Stop-VerifiedProcess($processInfo, [switch]$Dsh) {
    $current = Get-CimInstance Win32_Process -Filter ("ProcessId=$($processInfo.ProcessId)")
    if (-not $current -or $current.CreationDate -ne $processInfo.CreationDate) { return $false }
    $owned = if ($Dsh) { $current.Name -eq 'DeepSeek Harness.exe' } else {
        $order = Get-StopOrder $current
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
    $dshTargets = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'DeepSeek Harness.exe' })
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
if (-not $ComfyOnly -and [int]::TryParse("$(Get-Content -LiteralPath $hiderLock -Raw)".Trim(), [ref]$hiderLockPid) -and $killed.ContainsKey($hiderLockPid)) {
    Remove-Item -LiteralPath $hiderLock -Force -ErrorAction SilentlyContinue
}
if ($left.Count -or $dshLeft.Count) { exit 1 }
