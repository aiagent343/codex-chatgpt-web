[CmdletBinding(DefaultParameterSetName='Generate')]
param(
  [Parameter(ParameterSetName='Probe')][switch]$Probe,
  [Parameter(ParameterSetName='Generate')][string]$SpecPath,
  [Parameter(ParameterSetName='Generate')][string]$OutputPath,
  [Parameter(ParameterSetName='Validate')][string]$ValidatePath
)

$ErrorActionPreference = 'Stop'
$app = $null
$presentation = $null

function Rgb([int]$r, [int]$g, [int]$b) { return $r + ($g * 256) + ($b * 65536) }
function Add-Text($slide, [string]$text, [single]$left, [single]$top, [single]$width, [single]$height, [single]$size, [bool]$bold, [int]$color) {
  $shape = $slide.Shapes.AddTextbox(1, $left, $top, $width, $height)
  $shape.TextFrame.TextRange.Text = $text
  $shape.TextFrame.TextRange.Font.Name = 'Microsoft YaHei'
  $shape.TextFrame.TextRange.Font.NameFarEast = 'Microsoft YaHei'
  $shape.TextFrame.TextRange.Font.Size = $size
  $shape.TextFrame.TextRange.Font.Bold = $(if ($bold) { -1 } else { 0 })
  $shape.TextFrame.TextRange.Font.Color.RGB = $color
  $shape.TextFrame.MarginLeft = 0
  $shape.TextFrame.MarginRight = 0
  $shape.TextFrame.MarginTop = 0
  $shape.TextFrame.MarginBottom = 0
  return $shape
}
function Add-Footer($slide, [int]$index) {
  $null = Add-Text $slide 'ZhiLuoPan AI' 45 510 100 14 8 $false (Rgb 122 132 145)
  $number = Add-Text $slide $index.ToString('00') 880 508 30 14 8 $false (Rgb 122 132 145)
  $number.TextFrame.TextRange.ParagraphFormat.Alignment = 3
}

try {
  $app = New-Object -ComObject PowerPoint.Application
  if ($Probe) {
    Write-Output "POWERPOINT_COM_AVAILABLE=true version=$($app.Version)"
    exit 0
  }
  if ($ValidatePath) {
    $resolved = [IO.Path]::GetFullPath($ValidatePath)
    $presentation = $app.Presentations.Open($resolved, -1, -1, 0)
    $count = $presentation.Slides.Count
    if ($count -lt 1) { throw 'Presentation has no slides' }
    Write-Output "POWERPOINT_COM_REOPEN=true slides=$count"
    exit 0
  }
  if (-not $SpecPath -or -not $OutputPath) { throw 'SpecPath and OutputPath are required' }
  $spec = Get-Content -LiteralPath $SpecPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $target = [IO.Path]::GetFullPath($OutputPath)
  $presentation = $app.Presentations.Add(-1)
  $presentation.PageSetup.SlideSize = 15

  $cover = $presentation.Slides.Add(1, 12)
  $cover.FollowMasterBackground = 0
  $cover.Background.Fill.ForeColor.RGB = Rgb 255 255 255
  $bar = $cover.Shapes.AddShape(1, 0, 0, 16, 540)
  $bar.Fill.ForeColor.RGB = Rgb 17 17 17
  $bar.Line.Visible = 0
  $null = Add-Text $cover ([string]$spec.title) 65 150 775 105 36 $true (Rgb 17 17 17)
  if ($spec.subtitle) { $null = Add-Text $cover ([string]$spec.subtitle) 67 276 710 60 18 $false (Rgb 83 96 109) }
  $accent = $cover.Shapes.AddShape(1, 67, 345, 150, 3)
  $accent.Fill.ForeColor.RGB = Rgb 61 141 255
  $accent.Line.Visible = 0
  Add-Footer $cover 1

  $slideNumber = 2
  foreach ($content in $spec.slides) {
    $slide = $presentation.Slides.Add($slideNumber, 12)
    $slide.FollowMasterBackground = 0
    $slide.Background.Fill.ForeColor.RGB = Rgb 255 255 255
    $null = Add-Text $slide ([string]$content.title) 52 40 830 55 26 $true (Rgb 17 17 17)
    $rule = $slide.Shapes.AddShape(1, 52, 106, 856, 1)
    $rule.Fill.ForeColor.RGB = Rgb 200 205 211
    $rule.Line.Visible = 0
    $rail = $slide.Shapes.AddShape(1, 52, 134, 7, 320)
    $rail.Fill.ForeColor.RGB = $(if (($slideNumber % 2) -eq 0) { Rgb 61 141 255 } else { Rgb 109 203 244 })
    $rail.Line.Visible = 0
    $bullets = @($content.bullets)
    if ($bullets.Count -eq 0) { $bullets = @('Content pending') }
    $bulletMark = [char]0x2022
    $bodyText = ($bullets | ForEach-Object { "$bulletMark  $($_)" }) -join "`r`n`r`n"
    $body = Add-Text $slide $bodyText 82 134 790 320 19 $false (Rgb 37 42 49)
    $body.TextFrame.VerticalAnchor = 3
    if ($content.note) { $slide.NotesPage.Shapes.Placeholders.Item(2).TextFrame.TextRange.Text = [string]$content.note }
    Add-Footer $slide $slideNumber
    $slideNumber++
  }
  $presentation.SaveAs($target, 24)
  Write-Output "POWERPOINT_COM_GENERATED=true slides=$($presentation.Slides.Count)"
} catch {
  Write-Error $_.Exception.Message
  exit 1
} finally {
  if ($null -ne $presentation) {
    try { $presentation.Close() } catch {}
    try { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($presentation) } catch {}
  }
  if ($null -ne $app) {
    try { $app.Quit() } catch {}
    try { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($app) } catch {}
  }
  [GC]::Collect()
  [GC]::WaitForPendingFinalizers()
}
