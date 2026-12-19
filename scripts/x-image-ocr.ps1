# Windows OCR only. Read bytes over stdin and return marked account tokens only.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Foundation, ContentType=WindowsRuntime]
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and $_.GetGenericArguments().Count -eq 1
} | Select-Object -First 1
function Wait-OcrOperation($op, [Type]$type) {
  $asTask.MakeGenericMethod($type).Invoke($null,@($op)).GetAwaiter().GetResult()
}
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if (!$engine) {exit 2}
$stream = [Windows.Storage.Streams.InMemoryRandomAccessStream]::new()
$writer = [Windows.Storage.Streams.DataWriter]::new($stream)
$bytes = [IO.MemoryStream]::new()
[Console]::OpenStandardInput().CopyTo($bytes)
$writer.WriteBytes($bytes.ToArray())
$null = Wait-OcrOperation $writer.StoreAsync() ([uint32])
$stream.Seek(0)
$decoder = Wait-OcrOperation ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
if ([long]$decoder.PixelWidth * $decoder.PixelHeight -gt 40000000) {exit 2}
$transform = [Windows.Graphics.Imaging.BitmapTransform]::new()
$scale = [Math]::Min(2.0, [Math]::Min(2200,[Windows.Media.Ocr.OcrEngine]::MaxImageDimension) / [Math]::Max($decoder.PixelWidth,$decoder.PixelHeight))
$transform.ScaledWidth = [Math]::Max(1.0,$decoder.PixelWidth * $scale)
$transform.ScaledHeight = [Math]::Max(1.0,$decoder.PixelHeight * $scale)
$bitmap = Wait-OcrOperation ($decoder.GetSoftwareBitmapAsync([Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8,[Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied,$transform,[Windows.Graphics.Imaging.ExifOrientationMode]::RespectExifOrientation,[Windows.Graphics.Imaging.ColorManagementMode]::DoNotColorManage)) ([Windows.Graphics.Imaging.SoftwareBitmap])
$result = Wait-OcrOperation ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
foreach ($line in $result.Lines) {
  $text = $line.Text.Normalize([Text.NormalizationForm]::FormKC)
  foreach ($m in [regex]::Matches($text,'(?i)(?<![a-z0-9_./])(?:@|(?:https?://)?(?:www[.])?(?:x|twitter)[.]com/)\s*([a-z0-9_]{3,15})(?![a-z0-9_]|[.][a-z]|\s+[a-z0-9_])')) {
    [Console]::WriteLine($m.Groups[1].Value)
  }
}

