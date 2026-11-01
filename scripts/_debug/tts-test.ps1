param([string]$Text = "主人，人家试一下声音好不好听嘛。", [string]$Out = "E:/qq-bridge/audio/_test.mp3")
$ErrorActionPreference = 'Stop'
[void][Windows.Media.SpeechSynthesis.SpeechSynthesizer,Windows.Media,ContentType=WindowsRuntime]
$synth = New-Object Windows.Media.SpeechSynthesis.SpeechSynthesizer
$voices = [Windows.Media.SpeechSynthesis.SpeechSynthesizer]::AllVoices
Write-Output "VOICES:"
foreach ($v in $voices) { Write-Output ("  " + $v.DisplayName + " | " + $v.Language) }
$pick = $voices | Where-Object { $_.Language -like 'zh-CN*' } | Select-Object -First 1
if ($pick) { $synth.Voice = $pick; Write-Output ("PICK: " + $pick.DisplayName) }
$stream = $synth.SynthesizeTextToStreamAsync($Text).GetAwaiter().GetResult()
$tmpWav = $Out + '.wav'
$fileStream = [System.IO.File]::Create($tmpWav)
$inputStream = $stream.GetInputStreamAt(0)
$netStream = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($inputStream)
$netStream.CopyTo($fileStream)
$fileStream.Close(); $netStream.Close()
Write-Output ("WAV: " + (Get-Item $tmpWav).Length + " bytes")
& "E:/ffmpeg/ffmpeg.exe" -y -loglevel error -i $tmpWav -codec:a libmp3lame -qscale:a 4 $Out
Write-Output ("MP3: " + (Get-Item $Out).Length + " bytes")
Remove-Item $tmpWav -ErrorAction SilentlyContinue
