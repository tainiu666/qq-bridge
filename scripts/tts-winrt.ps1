param(
  [Parameter(Mandatory=$true)][string]$TextFile,
  [Parameter(Mandatory=$true)][string]$Out,
  [string]$VoiceMatch = 'zh-CN',
  [double]$Rate = 1.0,
  [int]$Volume = 100,
  [string]$Ffmpeg = 'E:/ffmpeg/ffmpeg.exe'
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null
[void][Windows.Media.SpeechSynthesis.SpeechSynthesizer,Windows.Media,ContentType=WindowsRuntime]
[void][Windows.Media.SpeechSynthesis.SpeechSynthesisStream,Windows.Media,ContentType=WindowsRuntime]

function Await($Op, $ResultType) {
  $asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
  })[0]
  $netTask = $asTask.MakeGenericMethod($ResultType).Invoke($null, @($Op))
  $netTask.Wait(-1) | Out-Null
  $netTask.Result
}

$text = [System.IO.File]::ReadAllText($TextFile, [System.Text.Encoding]::UTF8)
if (-not $text.Trim()) { throw 'empty text' }
$synth = New-Object Windows.Media.SpeechSynthesis.SpeechSynthesizer
$voices = [Windows.Media.SpeechSynthesis.SpeechSynthesizer]::AllVoices
foreach ($v in $voices) { Write-Output ('VOICE ' + $v.DisplayName + ' | ' + $v.Language) }
$pick = $voices | Where-Object { $_.Language -like ($VoiceMatch + '*') } | Select-Object -First 1
if (-not $pick) { $pick = $voices | Where-Object { $_.Language -like 'zh*' } | Select-Object -First 1 }
if (-not $pick) { throw 'no chinese voice installed' }
$synth.Voice = $pick
Write-Output ('PICK ' + $pick.DisplayName)
$ssml = '<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="zh-CN"><prosody rate="' + $Rate + '" volume="' + $Volume + '">' + [System.Security.SecurityElement]::Escape($text) + '</prosody></speak>'
$stream = Await ($synth.SynthesizeSsmlToStreamAsync($ssml)) ([Windows.Media.SpeechSynthesis.SpeechSynthesisStream])
$tmpWav = $Out + '.wav'
$fs = [System.IO.File]::Create($tmpWav)
$net = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($stream.GetInputStreamAt(0))
$net.CopyTo($fs)
$fs.Close(); $net.Close()
Write-Output ('WAV_BYTES ' + (Get-Item $tmpWav).Length)
& $Ffmpeg -y -loglevel error -i $tmpWav -codec:a libmp3lame -qscale:a 4 $Out
if (Test-Path $tmpWav) { Remove-Item $tmpWav -Force -ErrorAction SilentlyContinue }
Write-Output ('MP3_BYTES ' + (Get-Item $Out).Length)
