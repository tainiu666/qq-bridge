$rows = Get-CimInstance Win32_Process -Filter "Name='node.exe'"
foreach ($p in $rows) { $c = $p.CommandLine; if ($c.Length -gt 160) { $c = $c.Substring(0,160) }; Write-Output ("{0} | {1} | {2}" -f $p.ProcessId, $p.CreationDate, $c) }
