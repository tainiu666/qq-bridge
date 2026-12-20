# stop-targets.ps1 - pure stop-target policy extracted from scripts/stop-all.ps1.
# Only function definitions live here: no process enumeration, no I/O, no side effects.
# Callers pass the Context object explicitly:
#   Me, Root, GuardLockPid, SnowEntry, SnowNode, GsvEntry, GsvPython, ComfyRoot, ComfyPython

function Get-StopOrder {
    param(
        $ProcessInfo,
        $Context
    )

    if ($ProcessInfo.ProcessId -eq $Context.Me -or -not $ProcessInfo.CommandLine) { return -1 }
    $command = $ProcessInfo.CommandLine.Replace('/', '\')
    $exe = "$($ProcessInfo.ExecutablePath)".Replace('/', '\')
    $tokens = @([regex]::Matches($command, '"[^"]*"|[^\s"]+') | ForEach-Object { $_.Value.Trim('"') })
    $entry = $tokens | Select-Object -Skip 1 | Where-Object { $_ -notlike '-*' } | Select-Object -First 1
    switch ($ProcessInfo.Name) {
        'node.exe' {
            if ($entry -in @("$($Context.Root)\guard.mjs")) { return 0 }
            if ($entry -in @('guard.mjs', '.\guard.mjs') -and [string]$ProcessInfo.ProcessId -eq $Context.GuardLockPid) { return 0 }
            if ($entry -eq "$($Context.Root)\src\bridge.js") { return 1 }
            if ($entry -eq $Context.SnowEntry -or ($exe -eq $Context.SnowNode -and $entry -in @('index.mjs', '.\index.mjs'))) { return 3 }
        }
        { $_ -in @('powershell.exe', 'pwsh.exe') } {
            if ($command -match ('(?i)\s-File\s+"?' + [regex]::Escape("$($Context.Root)\scripts\") + '(?:gsv-server|hide-console-watch)\.ps1(?=[\s"]|$)')) { return 0 }
        }
        'cmd.exe' {
            if ($command -match ('(?i)\s\\[ck]\s+"{0,2}' + [regex]::Escape("$($Context.Root)\") + '(?:start\.bat|scripts\\start-tts\.cmd)(?=[\s"]|$)')) { return 0 }
        }
        { $_ -in @('python.exe', 'pythonw.exe') } {
            if ($entry -eq "$($Context.Root)\scripts\asr-multi-server.py") { return 1 }
            if ($entry -eq "$($Context.Root)\tools\lora_watch.py") { return 0 }
            if ($entry -eq "$($Context.Root)\tools\refs_watch.py" -and $tokens -notcontains '--once') { return 0 }
            if ($Context.GsvPython -in @($exe, $tokens[0]) -and $entry -in @($Context.GsvEntry, 'api_v2.py', '.\api_v2.py')) { return 1 }
            if ($Context.ComfyPython -in @($exe, $tokens[0]) -and $entry -in @("$($Context.ComfyRoot)\main.py", 'ComfyUI\main.py', '.\ComfyUI\main.py')) { return 2 }
        }
    }
    return -1
}

function Select-StopTargets {
    param(
        $Processes,
        $Context,
        [switch]$ComfyOnly
    )

    $position = 0
    $targets = foreach ($p in $Processes) {
        $order = Get-StopOrder -ProcessInfo $p -Context $Context
        if ($order -ge 0 -and (-not $ComfyOnly -or $order -eq 2)) {
            [pscustomobject]@{ Order = $order; Position = $position; Process = $p }
        }
        $position++
    }
    # Sort-Object is not stable on ties; Position keeps the caller's order within the same stop level.
    return $targets | Sort-Object -Property Order, Position | ForEach-Object { $_.Process }
}
