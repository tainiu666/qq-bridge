# Build a disposable candidate, never start it or update the installed gateway.
param(
    [Parameter(Mandatory)][string]$SourceRoot,
    [Parameter(Mandatory)][string]$RuntimeRoot
)
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../../..')).Path
$source = (Resolve-Path -LiteralPath $SourceRoot).Path
$runtime = (Resolve-Path -LiteralPath $RuntimeRoot).Path
$version = (Get-Content -Raw -LiteralPath (Join-Path $source 'package.json') | ConvertFrom-Json).version
if ($version -ne '2.4.2' -or !(Test-Path -LiteralPath (Join-Path $source 'packages/core/vite.config.ts'))) {
    throw 'Expected a clean SnowLuma 2.4.2 source tree'
}
$base = (New-Item -Path (Join-Path $repo '.tmp') -ItemType Directory -Force).FullName
$work = Join-Path $base ('sl-check-' + [guid]::NewGuid().ToString('N').Substring(0,10))
if ($work.StartsWith($source + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Source contains staging directory' }
function Invoke-SnowCheck([string]$Program, [string[]]$Arguments) {
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Program $Arguments failed ($LASTEXITCODE)" }
}
$oldUi = $env:BUILD_WEBUI
New-Item -ItemType Directory -Path $work | Out-Null
try {
    foreach ($item in Get-ChildItem -Force -LiteralPath $source) {
        if ($item.Name -in '.git','node_modules','dist','.env','CLAUDE.md') { continue }
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Use an unpacked source archive' }
        Copy-Item -LiteralPath $item.FullName -Destination $work -Recurse
    }
    Push-Location -LiteralPath $work
    try {
        Invoke-SnowCheck pnpm @('install','--frozen-lockfile','--ignore-scripts','--prefer-offline','--registry=https://registry.npmjs.org')
        Invoke-SnowCheck pnpm @('--filter','@snowluma/proton','build')
        $env:BUILD_WEBUI = 'true'
        Invoke-SnowCheck pnpm @('--filter','@snowluma/core','build')
        Invoke-SnowCheck pnpm @('--filter','@snowluma/ui','build')
        Push-Location packages/webui
        try {
            Invoke-SnowCheck node @('node_modules/typescript/bin/tsc','-b','--force')
            Invoke-SnowCheck node @('node_modules/vite/bin/vite.js','build')
        } finally { Pop-Location }
        Invoke-SnowCheck pnpm @('--filter','@snowluma/core','exec','vitest','run','tests/highway/pipeline.test.ts','tests/highway/video-upload.test.ts','tests/actions/message-send-receipt.test.ts')
        Invoke-SnowCheck pnpm @('--filter','@snowluma/onebot','exec','vitest','run','tests/send-video-fallback.test.ts')
        Invoke-SnowCheck pnpm @('--filter','@snowluma/protocol','exec','vitest','run','tests/highway/video-sha1-blocks.test.ts')
        $release = Get-Content dist/release.json -Raw | ConvertFrom-Json
        if ($release.target -ne 'win32-x64' -or $release.version -ne $version) { throw 'Unexpected build target' }
        foreach ($entry in @($release.entries) + 'client/index.html') {
            if (!(Test-Path -LiteralPath (Join-Path 'dist' $entry))) { throw "Missing $entry" }
        }
        $native = @(Get-ChildItem dist/native -File -Recurse | Where-Object Extension -in '.node','.dll')
        if (!$native.Count) { throw 'Missing native files' }
        foreach ($file in $native) {
            $relative = [IO.Path]::GetRelativePath((Resolve-Path dist).Path,$file.FullName)
            if ((Get-FileHash -LiteralPath $file.FullName).Hash -ne (Get-FileHash -LiteralPath (Join-Path $runtime $relative)).Hash) {
                throw "Native binary differs: $relative"
            }
        }
        Invoke-SnowCheck python @((Join-Path $repo 'tools/patch-snowluma-uinallow.py'),'dist','--check')
        Invoke-SnowCheck python @((Join-Path $repo 'tools/patch-snowluma-stale.py'),'dist')
        Invoke-SnowCheck python @((Join-Path $repo 'tools/patch-snowluma-video-meta.py'),'--target','dist/index.mjs')
        # The older Python patchers write CRLF on Windows. Match Vite's LF output.
        $bundle = (Resolve-Path -LiteralPath 'dist/index.mjs').Path
        [IO.File]::WriteAllText($bundle, [IO.File]::ReadAllText($bundle).Replace("`r`n", "`n"))
        foreach ($name in 'receipt','video-negotiation','local-v2') {
            Invoke-SnowCheck node @((Join-Path $PSScriptRoot "patch-snowluma-$name.mjs"),'dist/index.mjs','--apply')
        }
        $candidateHash = (Get-FileHash $bundle).Hash
        Invoke-SnowCheck node @((Join-Path $PSScriptRoot 'patch-snowluma-local-v2.mjs'),'dist/index.mjs','--restore')
        Invoke-SnowCheck node @((Join-Path $PSScriptRoot 'patch-snowluma-local-v2.mjs'),'dist/index.mjs','--apply')
        if ((Get-FileHash $bundle).Hash -ne $candidateHash) { throw 'Non-repeatable local upgrade' }
        Invoke-SnowCheck node @('--check','dist/index.mjs')
        Invoke-SnowCheck node @((Join-Path $PSScriptRoot 'test-snowluma-video-negotiation.mjs'))
        Invoke-SnowCheck node @((Join-Path $PSScriptRoot 'test-snowluma-local-v2.mjs'))
        "PASS SnowLuma $version, native binaries matched: $($native.Count). Staging only, no deployment."
    } finally { Pop-Location }
} finally {
    $env:BUILD_WEBUI = $oldUi
    $resolved = (Resolve-Path -LiteralPath $work).Path
    if ($resolved -eq $work -and (Split-Path $resolved -Parent) -eq $base -and (Split-Path $resolved -Leaf) -match '^sl-check-[a-f0-9]{10}$') {
        Remove-Item -LiteralPath $resolved -Force -Recurse
    }
}
