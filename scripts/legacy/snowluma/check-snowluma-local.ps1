# Read-only compatibility check. Never send a message or change a QQ installation.
param([Parameter(Mandatory)][string]$RuntimeRoot)
$ErrorActionPreference = 'Stop'
$runtime = (Resolve-Path -LiteralPath $RuntimeRoot).Path
$versions = @(Get-Process QQ -ErrorAction SilentlyContinue | ForEach-Object {
    try {
        foreach ($module in $_.Modules) {
            if ($module.FileName -match 'versions[\\/](\d+\.\d+\.\d+-\d+)[\\/]') {
                $Matches[1]
                break
            }
        }
    } catch { Write-Verbose 'Unable to inspect a QQ process' }
} | Sort-Object -Unique)
$runtimeVersion = (Get-Content (Join-Path $runtime 'package.json') -Raw | ConvertFrom-Json).version
"SnowLuma $runtimeVersion / QQ $($versions -join ', ')"
if ($versions.Count -ne 1 -or $versions[0] -ne '9.9.38-55723') {
    Write-Warning 'QQ changed or could not be identified. Verify receipt behavior on the next real send.'
}
$bundle = Join-Path $runtime 'index.mjs'
$source = [IO.File]::ReadAllText($bundle)
foreach ($marker in 'group receipt shape v2','video negotiation v2','group receipt diagnostics v1','data.duration ? { duration: Number(data.duration) }','SNOWLUMA_HOOK_ALLOW_UINS') {
    if (!$source.Contains($marker)) { throw "Missing local compatibility marker: $marker" }
}
foreach ($name in 'local-v2','video-negotiation') {
    & node (Join-Path $PSScriptRoot "patch-snowluma-$name.mjs") $bundle --check
    if ($LASTEXITCODE) { throw "Patch validation failed: $name" }
}
$repo = Split-Path $PSScriptRoot -Parent
$c = Get-Content (Join-Path $repo 'config.json') -Raw | ConvertFrom-Json
$token = $c.consoleToken
if (!$token) { $token = (Get-Content (Join-Path $repo 'state/console-token') -Raw).Trim() }
$headers = @{'x-console-token'=$token}
$status = Invoke-RestMethod http://127.0.0.1:3100/api/status -Headers $headers -TimeoutSec 10 -MaximumRedirection 0
$checks = Invoke-RestMethod http://127.0.0.1:3100/api/selfcheck -Headers $headers -TimeoutSec 15 -MaximumRedirection 0
$ok = @($checks.checks | Where-Object ok).Count
"QQ online=$($status.snowluma.accountOnline) DSH=$($status.dshReady) checks=$ok/$($checks.checks.Count)"
if (!$status.snowluma.accountOnline -or !$status.snowluma.good -or !$ok -or $ok -ne $checks.checks.Count) { throw 'Bridge is not ready' }
