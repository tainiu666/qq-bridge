#Requires -Version 5.1
# Runs on Windows PowerShell 5.1 and on PowerShell 7 (ASCII only, no PS7-only syntax).
<#
.SYNOPSIS
  Launcher for the 7799 ops console (scripts/console-ui.mjs).

.DESCRIPTION
  Goals (2026-12-08):
    * 7799 is the health / start-stop console. The desktop shortcut must land there.
    * Report the REAL child process (pid) and the REAL HTTP failure. Nothing swallowed.
    * Bounded readiness polling. The launcher never hangs.
    * Port conflicts are diagnosed: who owns the port, and is it already our console?
    * Repo path decoupled: every path resolves from this script's own folder.
    * ASCII only on purpose. A .ps1 without BOM is read as ANSI (GBK) by Windows
      PowerShell 5.1 and any non-ASCII byte can become a parse error. Keeping the
      file pure ASCII means it survives UTF-8 tooling and both PowerShell editions.

.PARAMETER Port
  Console port. 0 (default) = CONSOLE_UI_PORT env, else 7799.

.PARAMETER TimeoutSeconds
  Hard upper bound for readiness polling after a start attempt.

.PARAMETER NoOpen
  Do not open a browser. The VBS wrapper opens the page itself.

.PARAMETER ProbeOnly
  Report liveness and exit. Never starts anything.

.PARAMETER Json
  Print one JSON report line on stdout and nothing else (machine mode, never opens a page).

.PARAMETER UseTask
  Ignore the direct node spawn path and start through the scheduled task instead.

.EXAMPLE
  pwsh -NoProfile -File scripts/start-console.ps1

.EXAMPLE
  pwsh -NoProfile -File scripts/start-console.ps1 -Json -ProbeOnly
#>
[CmdletBinding()]
param(
  [int]$Port = 0,
  [int]$TimeoutSeconds = 25,
  [int]$PollIntervalMs = 350,
  [int]$ProbeTimeoutMs = 2500,
  [int]$ExitGraceMs = 1500,
  [switch]$NoOpen,
  [switch]$ProbeOnly,
  [switch]$Json,
  [switch]$UseTask,
  [string]$TaskName = 'QQBridge-Console',
  [string]$Root,
  [string]$ConsoleScript,
  [string]$ConsoleRoot,
  [string]$NodeExe,
  [string]$LogFile,
  [string]$ReportFile
)

$ErrorActionPreference = 'Continue'
$EXIT_OK = 0
$EXIT_PORT_CONFLICT = 2
$EXIT_CHILD_FAILED = 3
$EXIT_NOT_READY = 4
$EXIT_OPEN_FAILED = 5

$script:StartedAt = Get-Date
$script:Diag = New-Object System.Collections.Generic.List[string]
$script:ChildPid = 0
$script:ChildOut = ''
$script:ChildErr = ''

function Add-Diag {
  param([string]$Text)
  $null = $script:Diag.Add($Text)
  if ($script:LogPath) {
    try {
      $stamp = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
      Add-Content -LiteralPath $script:LogPath -Value ($stamp + '  [ps1] ' + $Text) -Encoding utf8 -ErrorAction SilentlyContinue
    } catch { }
  }
}

function Complete-Launch {
  param([int]$ExitCode, [string]$Reason)
  $script:Report.exitCode = $ExitCode
  $script:Report.reason = $Reason
  $script:Report.elapsedMs = [int]((Get-Date) - $script:StartedAt).TotalMilliseconds
  $script:Report.diagnostics = @($script:Diag)
  Add-Diag ('exit=' + $ExitCode + ' reason=' + $Reason)
  # ReportFile: machine-readable report for the offline regression and for
  # troubleshooting. This host's sandbox forbids piped stdio, so the test reads
  # this file instead of capturing stdout; a human can read the dumped JSON too.
  if ($ReportFile) {
    try { Set-Content -LiteralPath $ReportFile -Value ($script:Report | ConvertTo-Json -Depth 6) -Encoding utf8 -ErrorAction Stop } catch { }
  }
  if ($Json) {
    Write-Output ($script:Report | ConvertTo-Json -Depth 6 -Compress)
  } else {
    foreach ($line in $script:Diag) { Write-Host ('[start-console] ' + $line) }
    Write-Host ('[start-console] result=' + $Reason + ' exit=' + $ExitCode + ' url=' + $script:Report.url)
  }
  exit $ExitCode
}

# STRICT probe: only "HTTP 200 + our own marker" counts as the ops console.
#   - new build: response header x-qqbridge-console (non-empty value)
#   - legacy build: HTML contains BOTH fixed DOM ids id="btnStart" and id="logGsvIdle"
# Any other HTTP response (401 / 403 / 302 / 500 ...) is somebody else's page. It is
# reported as a port conflict right away, never opened and never treated as "ready".
# HttpWebRequest is used on purpose: Proxy=null (no system/env proxy) and
# AllowAutoRedirect=false (a 3xx stays a 3xx).
function Invoke-ConsoleProbe {
  param([string]$Url, [int]$TimeoutMs = 2500)
  $result = [ordered]@{ status = 0; marker = ''; ids = 0; error = '' }
  if ($TimeoutMs -lt 250) { $TimeoutMs = 250 }
  try {
    $req = [System.Net.HttpWebRequest]::Create($Url)
    $req.Method = 'GET'
    $req.Proxy = $null
    $req.AllowAutoRedirect = $false
    $req.Timeout = $TimeoutMs
    $req.ReadWriteTimeout = $TimeoutMs
    $req.KeepAlive = $false
    $req.UserAgent = 'qqbridge-console-launcher'
    $resp = $null
    try {
      $resp = $req.GetResponse()
    } catch [System.Net.WebException] {
      $we = $_.Exception
      if ($null -eq $we.Response) {
        $result.error = ($we.Status.ToString() + ': ' + $we.Message)
        return $result
      }
      $resp = $we.Response
    }
    try {
      $result.status = [int]$resp.StatusCode
      $marker = $resp.Headers['x-qqbridge-console']
      if ($marker) { $result.marker = [string]$marker }
      $stream = $resp.GetResponseStream()
      $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::UTF8)
      $body = $reader.ReadToEnd()
      $reader.Close()
      $stream.Close()
      if ($body -match 'id="btnStart"') { $result.ids = $result.ids + 1 }
      if ($body -match 'id="logGsvIdle"') { $result.ids = $result.ids + 1 }
    } finally {
      $resp.Close()
    }
  } catch {
    $result.error = ($_.Exception.GetType().Name + ': ' + $_.Exception.Message)
  }
  return $result
}

# Ready = HTTP 200 AND (new marker header OR the two legacy DOM ids). Nothing else.
function Test-ConsoleMarkers {
  param($Probe)
  if ($null -eq $Probe) { return $false }
  if ([int]$Probe.status -ne 200) { return $false }
  if ([string]$Probe.marker) { return $true }
  return ([int]$Probe.ids -ge 2)
}

function Get-FileTail {
  param([string]$Path, [int]$Lines = 8)
  try {
    if (-not $Path) { return @() }
    if (-not (Test-Path -LiteralPath $Path)) { return @() }
    # Force strings: ConvertTo-Json must never receive file/provider objects here
    return @(Get-Content -LiteralPath $Path -Tail $Lines -ErrorAction Stop | ForEach-Object { [string]$_ })
  } catch { return @() }
}

function Get-PortOwnerInfo {
  param([int]$P)
  $info = [ordered]@{ pid = 0; name = ''; commandLine = ''; source = '' }
  try {
    $conn = Get-NetTCPConnection -LocalPort $P -State Listen -ErrorAction Stop | Select-Object -First 1
    if ($conn) {
      $info.pid = [int]$conn.OwningProcess
      $info.source = 'Get-NetTCPConnection'
    }
  } catch { }
  if ($info.pid -eq 0) {
    try {
      $rows = & "$env:SystemRoot\System32\netstat.exe" -ano -p tcp 2>$null
      $pattern = ':' + $P + '\s+\S+\s+LISTENING\s+(\d+)\s*$'
      foreach ($row in $rows) {
        $m = [regex]::Match([string]$row, $pattern)
        if ($m.Success) {
          $info.pid = [int]$m.Groups[1].Value
          $info.source = 'netstat'
          break
        }
      }
    } catch { }
  }
  if ($info.pid -gt 0) {
    try { $info.name = (Get-Process -Id $info.pid -ErrorAction Stop).ProcessName } catch { $info.name = 'unknown' }
    try {
      $ci = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $info.pid) -ErrorAction Stop
      if ($ci) { $info.commandLine = [string]$ci.CommandLine }
    } catch { }
  }
  return $info
}

function Wait-Ready {
  param([int]$Seconds)
  $deadline = (Get-Date).AddSeconds([Math]::Max(1, $Seconds))
  $attempt = 0
  $last = $null
  while ($true) {
    $attempt++
    $remaining = [int](($deadline - (Get-Date)).TotalMilliseconds)
    $budget = [Math]::Min($ProbeTimeoutMs, [Math]::Max(250, $remaining))
    $last = Invoke-ConsoleProbe $script:Url $budget
    $script:Report.attempts = $attempt
    if (Test-ConsoleMarkers $last) { return $last }
    # An HTTP answer from something else is not worth waiting for: return now
    if ([int]$last.status -gt 0) { return $last }
    if ((Get-Date) -ge $deadline) { return $last }
    if ($script:ChildPid -gt 0) {
      $p = Get-Process -Id $script:ChildPid -ErrorAction SilentlyContinue
      if ($null -eq $p) { return $last }
    }
    $left = [int](($deadline - (Get-Date)).TotalMilliseconds)
    Start-Sleep -Milliseconds ([Math]::Min([Math]::Max(100, $PollIntervalMs), [Math]::Max(100, $left)))
  }
}

# Opening the browser is part of the launch contract: a REAL failure must make the
# launcher exit non-zero instead of pretending it worked. QQBRIDGE_OPEN_CMD is an
# explicit test seam: it receives the URL and its exit code decides success.
function Open-Console {
  $openCmd = [string]$env:QQBRIDGE_OPEN_CMD
  try {
    if ($openCmd) {
      & $openCmd $script:Url | Out-Null
      if ($LASTEXITCODE -ne 0) {
        Add-Diag ('open handler failed, exit=' + $LASTEXITCODE)
        return $false
      }
    } else {
      $target = $script:Url
      try {
        # A single-use proof of local launch. Only its digest goes to disk.
        $bytes = New-Object byte[] 32
        $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
        $rng.GetBytes($bytes)
        $rng.Dispose()
        $proof = [BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant()
        $sha = [Security.Cryptography.SHA256]::Create()
        $digest = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant()
        $sha.Dispose()
        $proofPath = Join-Path $script:WorkDir 'state\console-launch.sha256'
        [IO.File]::WriteAllText($proofPath, $digest)
        $target += '#launch=' + $proof
      } catch { Add-Diag 'launch proof unavailable; using normal login' }
      Start-Process -FilePath $target -ErrorAction Stop | Out-Null
    }
    Add-Diag ('opened ' + $script:Url)
    return $true
  } catch {
    Add-Diag 'open failed'
    return $false
  }
}

function Start-Child {
  # Unique names: a stale child log from an earlier launch must never be read back
  # as if it were this launch's real stderr.
  $stamp = (Get-Date).ToString('HHmmssfff')
  $outLog = Join-Path $script:RunDir ('console-ui.' + $stamp + '.out.log')
  $errLog = Join-Path $script:RunDir ('console-ui.' + $stamp + '.err.log')
  $argLine = '"' + $script:ScriptPath + '"'
  $prevPort = $env:CONSOLE_UI_PORT
  $prevRoot = $env:CONSOLE_UI_ROOT
  $env:CONSOLE_UI_PORT = [string]$Port
  if ($ConsoleRoot) { $env:CONSOLE_UI_ROOT = $ConsoleRoot }
  try {
    $startArgs = @{
      FilePath = $script:NodePath
      ArgumentList = $argLine
      WorkingDirectory = $script:WorkDir
      WindowStyle = 'Hidden'
      PassThru = $true
      RedirectStandardOutput = $outLog
      RedirectStandardError = $errLog
      ErrorAction = 'Stop'
    }
    $proc = Start-Process @startArgs
  } catch {
    Add-Diag ('spawn failed: ' + $_.Exception.Message)
    return $null
  } finally {
    $env:CONSOLE_UI_PORT = $prevPort
    $env:CONSOLE_UI_ROOT = $prevRoot
  }
  $script:ChildOut = $outLog
  $script:ChildErr = $errLog
  $script:ChildPid = [int]$proc.Id
  Add-Diag ('spawned node pid=' + $proc.Id + ' script=' + $script:ScriptPath)
  return $proc
}

# Read the task action (Command + Arguments) so a stale Node path shows up in the
# log instead of failing silently later. Best effort: any error returns ''.
# Only the executable of our own task is logged (plus whether it still exists).
# No full command lines of other services are ever printed.
function Get-TaskAction {
  param([string]$Name)
  $tmp = Join-Path $env:TEMP ('qqbridge-task-' + $PID + '.xml')
  $info = [ordered]@{ exe = ''; exists = $false }
  try {
    $null = & schtasks.exe /query /tn $Name /xml $tmp 2>&1
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $tmp)) { return $info }
    $raw = [string](Get-Content -LiteralPath $tmp -Raw -ErrorAction Stop)
    $cmd = [regex]::Match($raw, '<Command>(.*?)</Command>').Groups[1].Value
    if ($cmd) {
      $info.exe = $cmd
      $info.exists = [bool](Test-Path -LiteralPath $cmd)
    }
  } catch { } finally {
    try { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue } catch { }
  }
  return $info
}

function Start-ThroughTask {
  try {
    $null = & schtasks.exe /query /tn $TaskName 2>&1
    if ($LASTEXITCODE -ne 0) {
      Add-Diag ('scheduled task ' + $TaskName + ' not found')
      return $false
    }
    $taskInfo = Get-TaskAction $TaskName
    if ($taskInfo.exe) { Add-Diag ('task exe: ' + $taskInfo.exe + ' exists=' + $taskInfo.exists) }
    else { Add-Diag 'task exe unreadable (probably a stale path)' }
    $out = & schtasks.exe /run /tn $TaskName 2>&1
    $code = $LASTEXITCODE
    Add-Diag ('task run ' + $TaskName + ' exit=' + $code + ' out=' + (([string]$out).Trim()))
    return ($code -eq 0)
  } catch {
    Add-Diag ('task run failed: ' + $_.Exception.Message)
    return $false
  }
}

# ---- resolve everything from this script's own folder -----------------------
if (-not $Root) { $Root = Split-Path -Parent $PSScriptRoot }
$Root = (Resolve-Path -LiteralPath $Root).Path
if (-not $ConsoleScript) { $ConsoleScript = Join-Path $Root (Join-Path 'scripts' 'console-ui.mjs') }
$script:ScriptPath = $ConsoleScript
$script:WorkDir = if ($ConsoleRoot) { $ConsoleRoot } else { $Root }
# Node resolution: explicit -NodeExe, then the system Node, then PATH.
# QQBridge-Console points at an OLD user's Node path on this box, so the task is a
# fallback only and must never be the single dependency.
if (-not $NodeExe) {
  $systemNode = 'C:\Program Files\nodejs\node.exe'
  if (Test-Path -LiteralPath $systemNode) {
    $NodeExe = $systemNode
  } else {
    $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $cmd) { $cmd = Get-Command node -ErrorAction SilentlyContinue }
    if ($cmd) { $NodeExe = $cmd.Source }
  }
}
$script:NodePath = $NodeExe

if ($Port -le 0) {
  $envPort = 0
  if ($env:CONSOLE_UI_PORT) { $null = [int]::TryParse($env:CONSOLE_UI_PORT, [ref]$envPort) }
  $Port = if ($envPort -gt 0) { $envPort } else { 7799 }
}
$ProbeHost = '127.0.0.1'
$script:Url = 'http://' + $ProbeHost + ':' + $Port + '/'

if (-not $LogFile) {
  $stateDir = Join-Path $Root 'state'
  if (Test-Path -LiteralPath $stateDir) { $LogFile = Join-Path $stateDir 'start-console.log' }
  else { $LogFile = Join-Path $env:TEMP 'start-console.log' }
}
$script:LogPath = $LogFile
$script:RunDir = Split-Path -Parent $LogFile
if (-not $script:RunDir -or -not (Test-Path -LiteralPath $script:RunDir)) { $script:RunDir = $env:TEMP }

$script:Report = [ordered]@{
  ok = $false
  reason = ''
  url = $script:Url
  port = $Port
  root = $Root
  script = $script:ScriptPath
  node = $script:NodePath
  alive = $false
  started = $false
  pid = 0
  httpStatus = 0
  httpError = ''
  attempts = 0
  elapsedMs = 0
  exitCode = 0
  portOwner = ''
  portOwnerPid = 0
  childLog = ''
  childErrors = @()
  logFile = $LogFile
  at = (Get-Date).ToString('o')
}

Add-Diag ('launcher root=' + $Root)
Add-Diag ('probe url=' + $script:Url + ' timeoutSeconds=' + $TimeoutSeconds)

# ---- 1) strict readiness: HTTP 200 + our own marker only ------------------
$probe = Invoke-ConsoleProbe $script:Url $ProbeTimeoutMs
$script:Report.httpStatus = [int]$probe.status
$script:Report.httpError = [string]$probe.error
if (Test-ConsoleMarkers $probe) {
  $script:Report.alive = $true
  $script:Report.ok = $true
  if ($probe.marker) { Add-Diag ('already ready: HTTP 200 marker=header') }
  else { Add-Diag 'already ready: HTTP 200 marker=legacy-dom' }
  if (-not $NoOpen -and -not $Json) {
    if (-not (Open-Console)) { Complete-Launch $EXIT_OPEN_FAILED 'open-failed' }
  }
  Complete-Launch $EXIT_OK 'already-alive'
}

# Anything else speaking HTTP on that port is NOT our console: report it at once.
if ([int]$probe.status -gt 0) {
  $owner = Get-PortOwnerInfo $Port
  if ($owner.pid -gt 0) {
    $script:Report.portOwnerPid = [int]$owner.pid
    $script:Report.portOwner = ([string]$owner.name + ' pid=' + $owner.pid)
  }
  Add-Diag ('HTTP ' + $probe.status + ' without our console marker: this is not the ops console')
  Add-Diag ('port ' + $Port + ' is answering but belongs to something else; refusing to open or start')
  Complete-Launch $EXIT_PORT_CONFLICT ('port-conflict-http-' + $probe.status)
}
Add-Diag ('no HTTP answer: ' + $probe.error)
if ($ProbeOnly) { Complete-Launch $EXIT_NOT_READY 'probe-only-not-alive' }

# ---- 2) port taken by a non-HTTP listener --------------------------------
$owner = Get-PortOwnerInfo $Port
if ($owner.pid -gt 0) {
  $script:Report.portOwnerPid = [int]$owner.pid
  $script:Report.portOwner = ([string]$owner.name + ' pid=' + $owner.pid + ' via=' + [string]$owner.source)
  Add-Diag ('port ' + $Port + ' is LISTENING but no HTTP console answered')
  Add-Diag ('port owner: ' + $script:Report.portOwner)
  # Legacy listener compatibility. The command line is only used to decide
  # "is this one of ours"; it is never printed in full.
  $ours = $false
  if ($owner.commandLine -match 'console-ui\.(?:mjs|js)|start-console\.(?:vbs|ps1)|CONSOLE_UI_PORT') { $ours = $true }
  if ($ours) {
    Add-Diag 'owner matches our console pattern: waiting for it instead of spawning a second one'
    $script:Report.pid = [int]$owner.pid
    $probe = Wait-Ready $TimeoutSeconds
    $script:Report.httpStatus = [int]$probe.status
    $script:Report.httpError = [string]$probe.error
    if (Test-ConsoleMarkers $probe) {
      $script:Report.alive = $true
      $script:Report.ok = $true
      Add-Diag ('adopted running console pid=' + $owner.pid)
      if (-not $NoOpen -and -not $Json) {
        if (-not (Open-Console)) { Complete-Launch $EXIT_OPEN_FAILED 'open-failed' }
      }
      Complete-Launch $EXIT_OK 'adopted-existing'
    }
    Complete-Launch $EXIT_NOT_READY 'not-ready-owned'
  }
  Add-Diag 'foreign listener on the console port: refusing to start a second instance'
  Add-Diag 'fix: stop the owner, or run this script with -Port <other>'
  Complete-Launch $EXIT_PORT_CONFLICT 'port-conflict-foreign'
}

# ---- 3) preflight ----------------------------------------------------------
if (-not $script:NodePath) {
  Add-Diag 'node not found on PATH'
  Complete-Launch $EXIT_CHILD_FAILED 'node-missing'
}
if (-not (Test-Path -LiteralPath $script:ScriptPath)) {
  Add-Diag ('console script missing: ' + $script:ScriptPath)
  Complete-Launch $EXIT_CHILD_FAILED 'console-script-missing'
}

# ---- 4) start --------------------------------------------------------------
$proc = $null
if ($UseTask) {
  Add-Diag 'start strategy: scheduled task (forced)'
  $null = Start-ThroughTask
} else {
  Add-Diag 'start strategy: direct node spawn (real pid, real stderr)'
  $proc = Start-Child
  if ($null -eq $proc) {
    Add-Diag 'direct spawn failed, falling back to scheduled task'
    $null = Start-ThroughTask
  }
}

if ($proc) {
  # Quick failure detection: poll every 100ms up to ExitGraceMs instead of one long sleep.
  $quickUntil = (Get-Date).AddMilliseconds([Math]::Max(300, $ExitGraceMs))
  while ((Get-Date) -lt $quickUntil) {
    $exited = $false
    try { $exited = [bool]$proc.HasExited } catch { $exited = $false }
    if ($exited) { break }
    Start-Sleep -Milliseconds 100
  }
  $exited = $false
  try { $exited = [bool]$proc.HasExited } catch { $exited = $false }
  if ($exited) {
    $tail = Get-FileTail $script:ChildErr 8
    $script:Report.pid = $script:ChildPid
    $script:Report.childLog = $script:ChildErr
    $script:Report.childErrors = @($tail | ForEach-Object { [string]$_ })
    $exitCode = ''
    try { $proc.Refresh(); $exitCode = $proc.ExitCode } catch { }
    Add-Diag ('child exited early, code=' + $exitCode)
    foreach ($line in $tail) { Add-Diag ('stderr: ' + $line) }
    $joined = [string]::Join([Environment]::NewLine, @($tail))
    if ($joined -match 'EADDRINUSE|address already in use') {
      # Parallel launch: another launcher may have won the bind. Confirm it is really
      # ready (strict marker) before calling this a conflict.
      Add-Diag 'bind failed while another instance may have won the race: re-probing before deciding'
      $raceProbe = Wait-Ready 3
      if (Test-ConsoleMarkers $raceProbe) {
        $script:Report.httpStatus = [int]$raceProbe.status
        $script:Report.alive = $true
        $script:Report.ok = $true
        Add-Diag 'race adopted: the other instance is ready'
        if (-not $NoOpen -and -not $Json) {
          if (-not (Open-Console)) { Complete-Launch $EXIT_OPEN_FAILED 'open-failed' }
        }
        Complete-Launch $EXIT_OK 'race-adopted'
      }
      Add-Diag 'no other instance became ready: reporting a port conflict'
      Complete-Launch $EXIT_PORT_CONFLICT 'port-conflict-child'
    }
    Complete-Launch $EXIT_CHILD_FAILED 'child-exited'
  }
}

# ---- 5) bounded readiness polling -----------------------------------------
$probe = Wait-Ready $TimeoutSeconds
$script:Report.httpStatus = [int]$probe.status
$script:Report.httpError = [string]$probe.error
$script:Report.attempts = [Math]::Max(1, [int]$script:Report.attempts)

if (Test-ConsoleMarkers $probe) {
  $script:Report.alive = $true
  $script:Report.ok = $true
  if ($script:ChildPid -gt 0) {
    $script:Report.started = $true
    $script:Report.pid = $script:ChildPid
  }
  Add-Diag ('ready: HTTP 200 attempts=' + $script:Report.attempts)
  if (-not $NoOpen -and -not $Json) {
    if (-not (Open-Console)) { Complete-Launch $EXIT_OPEN_FAILED 'open-failed' }
  }
  Complete-Launch $EXIT_OK 'started'
}

# ---- 6) failed: real diagnostics, then clean up what we spawned ------------
$tail = Get-FileTail $script:ChildErr 12
$script:Report.childLog = $script:ChildErr
$script:Report.childErrors = @($tail)
foreach ($line in $tail) { Add-Diag ('stderr: ' + $line) }
if ($script:ChildPid -gt 0) {
  $script:Report.pid = $script:ChildPid
  Add-Diag ('not ready within ' + $TimeoutSeconds + 's, stopping spawned pid=' + $script:ChildPid)
  try { Stop-Process -Id $script:ChildPid -Force -ErrorAction SilentlyContinue } catch { }
}
Add-Diag ('last HTTP failure: ' + $probe.error)
if ([int]$probe.status -gt 0) {
  Add-Diag ('HTTP ' + $probe.status + ' answered without our marker while waiting: not our console')
  Complete-Launch $EXIT_PORT_CONFLICT ('port-conflict-http-' + $probe.status)
}
Complete-Launch $EXIT_NOT_READY 'not-ready'
