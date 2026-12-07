$ErrorActionPreference='Stop'
$desktop = [Environment]::GetFolderPath('Desktop')
$lnk = Join-Path $desktop '小肥鱼控制台.lnk'
$sh = New-Object -ComObject WScript.Shell
$s = $sh.CreateShortcut($lnk)
$s.TargetPath = 'C:\Windows\System32\wscript.exe'
$s.Arguments = '"E:\qq-bridge\scripts\start-console.vbs"'
$s.WorkingDirectory = 'E:\qq-bridge'
$s.IconLocation = 'C:\Windows\System32\shell32.dll,14'
$s.Description = '小肥鱼控制台：看服务/接口，一键启停'
$s.Save()
Write-Output ('ok ' + $lnk)
