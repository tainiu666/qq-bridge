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
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder buf, int n);
}
'@
# Only these window titles get hidden. Deliberately narrow: never touch your own terminals.
# 2026-12-07 补 GPT-SoVITS：voice-ensure.js 按需拉 api_v2，窗口标题就是可执行文件路径，
# 而且它会写成正斜杠（F:/tts/gsv/Scripts/python.exe），反斜杠那条匹配不到。两种都收。
$patterns = @(
  'E:\SnowLuma\node.exe',
  'E:\SnowLuma\launcher',
  'E:/SnowLuma/node.exe',
  'F:\tts\gsv\Scripts\python.exe',
  'F:/tts/gsv/Scripts/python.exe'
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
        if ($title -like ('*' + $p + '*')) {
          # 2026-12-07：Windows 11 默认把控制台托管给 Windows Terminal，这类窗口
          # 的类名是 CASCADIA_HOSTING_WINDOW_CLASS，SW_HIDE 完全无效（实测 ShowWindow(0)
          # 返回 False、窗口照旧可见）。只有 SW_MINIMIZE 有效，所以按类名分流。
          $cls = New-Object System.Text.StringBuilder 256
          [void][ConHide]::GetClassName($h, $cls, 256)
          $nCmdShow = if ($cls.ToString() -eq 'CASCADIA_HOSTING_WINDOW_CLASS') { 6 } else { 0 }
          [void][ConHide]::ShowWindow($h, $nCmdShow); $script:hiddenCount++; break
        }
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
