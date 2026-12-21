#Requires -Version 5.1
[CmdletBinding()]
param([switch]$CheckOnly)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$client = $null
try {
    $cfg = Get-Content -LiteralPath (Join-Path $root 'config.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $port = [int]$cfg.consolePort
    if ($port -lt 1 -or $port -gt 65535) { $port = 3100 }
    $base = "http://127.0.0.1:$port/"
    $owner = Get-Content -LiteralPath (Join-Path $root 'state/bridge.lock') -Raw -Encoding UTF8 | ConvertFrom-Json
    $listener = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $port -State Listen
    if ($listener.OwningProcess -ne [int]$owner.pid) { throw 'Unexpected listener' }
    $token = ([string]$cfg.consoleToken).Trim()
    if ($token -cnotmatch '^[a-zA-Z0-9_-]{16,128}$') {
        $token = (Get-Content -LiteralPath (Join-Path $root 'state/console-token') -Raw -Encoding UTF8).Trim()
    }
    if (!$token) { throw 'Missing token' }
    Add-Type -AssemblyName System.Net.Http
    $handler = New-Object System.Net.Http.HttpClientHandler
    $handler.UseProxy = $false
    $handler.AllowAutoRedirect = $false
    $client = New-Object System.Net.Http.HttpClient($handler)
    $client.Timeout = [TimeSpan]::FromSeconds(5)
    $client.DefaultRequestHeaders.Add('x-console-token', $token)
    if ($CheckOnly) {
        $result = $client.GetAsync($base).GetAwaiter().GetResult()
        if (!$result.IsSuccessStatusCode) { throw 'Console unavailable' }
        return
    }
    $body = New-Object System.Net.Http.StringContent('{}', [Text.Encoding]::UTF8, 'application/json')
    $result = $client.PostAsync($base + 'api/console/desktop-login', $body).GetAwaiter().GetResult()
    if (!$result.IsSuccessStatusCode) { throw 'Login unavailable' }
    $ticket = $result.Content.ReadAsStringAsync().GetAwaiter().GetResult() | ConvertFrom-Json
    if ($ticket.code -cnotmatch '^[a-f0-9]{64}$') { throw 'Invalid response' }
    Start-Process -FilePath ($base + '#desktop=' + $ticket.code)
} catch {
    if ($CheckOnly) { throw 'Console readiness check failed' }
    $shell = New-Object -ComObject WScript.Shell
    [void]$shell.Popup('请确认 QQ 桥接已启动，再重新打开完整控制台。', 10, '小肥鱼完整控制台', 48)
    exit 1
} finally {
    if ($client) { $client.Dispose() }
}