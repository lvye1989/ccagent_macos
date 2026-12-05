// Bundled with the CLI so npm and desktop installations run the same native worker.
// JSON lines on stdin/stdout keep input paths out of the PowerShell command line.
export const powerPointBatchScript = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$utf8 = New-Object Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8
$reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8)

function Send-Reply($value) {
  [Console]::Out.WriteLine((ConvertTo-Json -InputObject $value -Depth 9 -Compress))
  [Console]::Out.Flush()
}
function Check-Cancellation {
  # EOF is the cancellation signal even if the Node process exited without a close message.
  if ($pendingLine.IsCompleted -and $null -eq $pendingLine.GetAwaiter().GetResult()) {
    throw 'PowerPoint review was canceled.'
  }
}
function Add-Issue($issues, $code, $severity, $label, $detail) {
  $issues.Add(@{ code = $code; severity = $severity; shape = $label; detail = $detail })
}
function Inspect-Shape($shape, $label, $topLevel, $audit) {
  if ($shape.Visible -eq 0) { return }
  $left = [double]$shape.Left
  $top = [double]$shape.Top
  $width = [double]$shape.Width
  $height = [double]$shape.Height
  $rotation = [math]::Abs([double]$shape.Rotation) % 360
  $axisAligned = $rotation -lt 0.01 -or $rotation -gt 359.99

  # Partially off-canvas artwork can be intentional bleed. For rotated shapes
  # PowerPoint reports the unrotated box, so avoid unreliable geometry flags.
  if ($topLevel -and $axisAligned -and ($left -lt -1 -or $top -lt -1 -or
      $left + $width -gt $widthPt + 1 -or $top + $height -gt $heightPt + 1)) {
    Add-Issue $audit.issues 'shape_outside_slide' 'warning' $label 'Shape crosses the slide boundary by more than 1 pt.'
  }
  if ($shape.HasTextFrame -eq -1) {
    $frame = $shape.TextFrame
    if ($frame.HasText -eq -1) {
      $text = $frame.TextRange
      $value = [string]$text.Text
      if (-not [string]::IsNullOrWhiteSpace($value)) {
        $audit.textFrames++
        if ($axisAligned -and $frame.Orientation -eq 1) {
          $excerpt = ($value -replace '\s+', ' ').Trim()
          if ($excerpt.Length -gt 56) { $excerpt = $excerpt.Substring(0, 55) + '…' }
          $shapeId = [int]$shape.Id
          $location = ('ID {0}, box x={1:N1} y={2:N1} w={3:N1} h={4:N1} pt, text "{5}".' -f $shapeId,$left,$top,$width,$height,$excerpt)
          $textWidth = [double]$text.BoundWidth
          $textHeight = [double]$text.BoundHeight
          if ($textWidth -gt $width + 2 -or $textHeight -gt $height + 2) {
            Add-Issue $audit.issues 'text_overflow' 'error' $label ($location + (' Text bounds {0:N1} x {1:N1} pt exceed the shape.' -f $textWidth,$textHeight))
          }
          if ($topLevel) {
            $textLeft = [double]$text.BoundLeft
            $textTop = [double]$text.BoundTop
            if ($textWidth -gt 0 -and $textHeight -gt 0) {
              $audit.textBounds.Add(@{ label = $label; id = $shapeId; excerpt = $excerpt; x = $textLeft; y = $textTop; width = $textWidth; height = $textHeight })
            }
            if ($textLeft -lt -2 -or $textTop -lt -2 -or $textLeft + $textWidth -gt $widthPt + 2 -or $textTop + $textHeight -gt $heightPt + 2) {
              Add-Issue $audit.issues 'text_outside_slide' 'error' $label ($location + ' Rendered text crosses the slide boundary by more than 2 pt.')
            }
          }
        }
      }
    }
  }
  if ($shape.Type -eq 6) {
    $children = $shape.GroupItems
    for ($i = 1; $i -le $children.Count; $i++) {
      $member = $children.Item($i)
      Inspect-Shape $member ($label + '/' + $member.Name) $false $audit
    }
  }
  if ($shape.HasTable -eq -1) {
    $table = $shape.Table
    $rows = $table.Rows.Count
    $cols = $table.Columns.Count
    for ($r = 1; $r -le $rows; $r++) {
      for ($c = 1; $c -le $cols; $c++) {
        $cellShape = $table.Cell($r, $c).Shape
        Inspect-Shape $cellShape ($label + '/cell-' + $r + '-' + $c) $false $audit
      }
    }
  }
}

$app = $null
$deck = $null
$quitWhenEmpty = $false
try {
  $firstLine = $reader.ReadLine()
  if ($null -eq $firstLine) { return }
  $source = (ConvertFrom-Json -InputObject $firstLine).sourcePath
  $pendingLine = $reader.ReadLineAsync()
  Check-Cancellation
  $quitWhenEmpty = @(Get-Process -Name POWERPNT -ErrorAction SilentlyContinue).Count -eq 0
  $app = New-Object -ComObject PowerPoint.Application
  $presentations = $app.Presentations
  # Never adopt an existing interactive presentation as our automation document.
  for ($i = 1; $i -le $presentations.Count; $i++) {
    if ($presentations.Item($i).FullName -eq $source) { throw 'The review snapshot is already open in PowerPoint.' }
  }
  $deck = $presentations.Open($source, -1, 0, 0)
  $slideCount = $deck.Slides.Count
  $widthPt = [double]$deck.PageSetup.SlideWidth
  $heightPt = [double]$deck.PageSetup.SlideHeight
  if ($slideCount -lt 1 -or $widthPt -le 0 -or $heightPt -le 0) { throw 'The deck has no renderable slides or page size.' }
  Send-Reply @{ ok = $true; data = @{ slideCount = $slideCount } }
  while ($true) {
    $line = $pendingLine.GetAwaiter().GetResult()
    if ($null -eq $line) { break }
    $pendingLine = $reader.ReadLineAsync()
    $cmd = ConvertFrom-Json -InputObject $line
    $rows = [Collections.Generic.List[object]]::new()
    $inspectTime = [Diagnostics.Stopwatch]::new()
    $renderTime = [Diagnostics.Stopwatch]::new()
    $pdfTime = [Diagnostics.Stopwatch]::new()
    $pages = if ($cmd.slides -is [string] -and $cmd.slides -eq 'all') { 1..$slideCount } else { $cmd.slides }
    # PowerPoint.Export uses pixels while its page and shape geometry is in points.
    $pixelsWide = 1600
    $pixelsHigh = [math]::Max(1, [int][math]::Round($pixelsWide * $heightPt / $widthPt))
    foreach ($page in $pages) {
      Check-Cancellation
      if ($page -lt 1 -or $page -gt $slideCount) { throw "Invalid slide number $page." }
      $slide = $deck.Slides.Item([int]$page)
      $audit = @{ page = [int]$page; shapeCount = 0; textFrames = 0; issues = [Collections.Generic.List[object]]::new(); textBounds = [Collections.Generic.List[object]]::new() }
      if ($cmd.inspect) {
        $inspectTime.Start()
        $shapes = $slide.Shapes
        $audit.shapeCount = $shapes.Count
        for ($j = 1; $j -le $audit.shapeCount; $j++) {
          Check-Cancellation
          $shape = $shapes.Item($j)
          Inspect-Shape $shape ([string]$shape.Name) $true $audit
        }
        $inspectTime.Stop()
      }
      if ($cmd.render) {
        $renderTime.Start()
        $preview = [IO.Path]::Combine($cmd.previewDir, ('slide-' + $page + '.png'))
        $slide.Export($preview, 'PNG', $pixelsWide, $pixelsHigh)
        if (-not [IO.File]::Exists($preview) -or [IO.FileInfo]::new($preview).Length -eq 0) { throw "PowerPoint produced no preview for slide $page." }
        $audit.previewPath = $preview
        $renderTime.Stop()
      }
      $rows.Add($audit)
    }
    $result = @{ slideCount = $slideCount; widthPt = $widthPt; heightPt = $heightPt; presentationOpens = 1; slides = $rows }
    if ($cmd.pdfPath) {
      Check-Cancellation
      # SaveCopyAs (ppSaveAsPDF) leaves the active presentation associated with its source.
      $pdfTime.Start()
      $deck.SaveCopyAs($cmd.pdfPath, 32)
      if (-not [IO.File]::Exists($cmd.pdfPath) -or [IO.FileInfo]::new($cmd.pdfPath).Length -eq 0) { throw 'PowerPoint produced no PDF.' }
      $result.pdfPath = $cmd.pdfPath
      $pdfTime.Stop()
    }
    $result.operationMs = @{ inspect = $inspectTime.Elapsed.TotalMilliseconds; png = $renderTime.Elapsed.TotalMilliseconds; pdf = $pdfTime.Elapsed.TotalMilliseconds }
    Send-Reply @{ ok = $true; data = $result }
  }
} catch {
  Send-Reply @{ ok = $false; error = $_.Exception.Message }
} finally {
  if ($null -ne $deck) { try { $deck.Close() } catch {} }
  if ($null -ne $app -and $quitWhenEmpty) {
    try { if ($app.Presentations.Count -eq 0) { $app.Quit() } } catch {}
  }
  if ($null -ne $deck) { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($deck) }
  if ($null -ne $app) { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($app) }
  $reader.Dispose()
}
`;
