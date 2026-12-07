param([switch]$Once, [int]$IntervalSec = 20)
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class ConHide {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder buf, int n);
}
'@
# Only these window titles get hidden. Deliberately narrow: never touch your own terminals.
$patterns = @(
  'E:\SnowLuma\node.exe',
  'E:\SnowLuma\launcher'
)
function Hide-Matching {
  $script:hiddenCount = 0
  $cb = [ConHide+EnumProc]{
    param($h, $l)
    if ([ConHide]::IsWindowVisible($h)) {
      $t = New-Object System.Text.StringBuilder 512
      [void][ConHide]::GetWindowText($h, $t, 512)
      $title = $t.ToString()
      foreach ($p in $patterns) {
        if ($title -like ('*' + $p + '*')) { [void][ConHide]::ShowWindow($h, 0); $script:hiddenCount++; break }
      }
    }
    return $true
  }
  [void][ConHide]::EnumWindows($cb, [IntPtr]::Zero)
  return $script:hiddenCount
}
$pidFile = 'E:\qq-bridge\state\hide-console.pid'
if (-not $Once) {
  $mutex = New-Object System.Threading.Mutex($false, 'Local\QQBridgeHideConsole')
  $got = $false
  try { $got = $mutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $got = $true }
  if (-not $got) { exit 0 }
  Set-Content -Path $pidFile -Value $PID -Encoding ASCII
}
do {
  $n = Hide-Matching
  if ($n -gt 0) { Add-Content -Path 'E:\qq-bridge\state\hide-console.log' -Value ((Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' hidden=' + $n) -Encoding UTF8 }
  if ($Once) { break }
  Start-Sleep -Seconds $IntervalSec
} while ($true)
