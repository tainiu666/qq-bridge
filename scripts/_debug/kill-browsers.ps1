$ErrorActionPreference = 'Continue'
$procs = Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'chrome|msedge' }
Write-Output ('total browsers: ' + ($procs | Measure-Object).Count)
foreach ($p in $procs) {
  $cl = [string]$p.CommandLine
  $short = $cl.Substring(0, [Math]::Min(110, $cl.Length))
  $hit = $cl -like '*qq-bridge*' -or $cl -like '*web-read-profile*'
  Write-Output ($p.ProcessId.ToString() + ' hit=' + $hit + ' ' + $short)
  if ($hit) { try { Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop; Write-Output ('  killed ' + $p.ProcessId) } catch { Write-Output ('  kill fail') } }
}
$dir = 'E:/qq-bridge/state/web-read-profile'
if (Test-Path $dir) {
  foreach ($f in @('SingletonLock','SingletonCookie','SingletonSocket')) {
    $p = Join-Path $dir $f
    if (Test-Path $p) { Remove-Item $p -Force -ErrorAction SilentlyContinue; Write-Output ('removed ' + $f) }
  }
  Write-Output 'profile dir present'
} else { Write-Output 'no profile dir' }
