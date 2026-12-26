function Assert-PanelLayout([bool]$Ok, [string]$Message) { if (!$Ok) { throw $Message } }

$script:PanelPinned = @()
$script:PanelLastQtyPath = Join-Path ([IO.Path]::GetTempPath()) "panel-lastqty-$([guid]::NewGuid().ToString('N')).json"
$form.PerformLayout()
Assert-PanelLayout (!$buy.Enabled -and !$close.Enabled -and !$lower.Enabled -and !$breakout.Enabled -and !$priceStop.Enabled -and !$cancel.Enabled -and $restart.Enabled -and $pill.Text -match 'Not ready') 'nothing is clickable before the executor is ready'
Assert-PanelLayout ($buy.Height -ge 56 -and $close.Height -ge 56 -and $buy.AccessibleName -ceq 'Buy' -and $lower.AccessibleName -match ' low') 'big primary actions'
$sizes = ($layout.Controls | ForEach-Object { "[" + $_.Height + ": " + (($_.Controls | ForEach-Object { $_.GetType().Name.Substring(0,4) + $_.Height + "/m" + $_.Margin.Vertical }) -join " ") + "]" }) -join " "

function Get-PanelUsedSize($Control) {
    if ($Control -isnot [Windows.Forms.FlowLayoutPanel] -or !$Control.AutoSize) { return $Control.Size }
    $w = 0; $h = 0
    foreach ($c in $Control.Controls) { if (Test-PanelShown $c) { $u = Get-PanelUsedSize $c; $w = [Math]::Max($w, $c.Left + $u.Width + $c.Margin.Right); $h = [Math]::Max($h, $c.Top + $u.Height + $c.Margin.Bottom) } }
    if ($w -eq 0) { return $Control.Size }
    [Drawing.Size]::new([Math]::Min($Control.Width, $w + $Control.Padding.Right), [Math]::Min($Control.Height, $h + $Control.Padding.Bottom))
}
function Get-PanelClipped($Control, [string]$Path = '') {
    foreach ($child in $Control.Controls) {
        if (!(Test-PanelShown $child) -or $child -eq $receipts -or $child -eq $qtyMask) { continue }
        $name = if ($child.AccessibleName) { $child.AccessibleName } elseif ($child.Text -and $child.Text.Length -le 12) { $child.Text } else { $child.GetType().Name }
        $where = "$Path/$name"
        $room = $Control.ClientSize

        $used = Get-PanelUsedSize $child; $right = $child.Left + $used.Width; $bottom = $child.Top + $used.Height
        if ($child.Left -lt -1 -or $child.Top -lt -1 -or $right -gt $room.Width + 1 -or $bottom -gt $room.Height + 1) {
            "$where out of bounds: $($child.Left),$($child.Top)-$right,$bottom parent $($room.Width)x$($room.Height)"
        }
        if (($child -is [Windows.Forms.Button] -or $child -is [Windows.Forms.CheckBox] -or ($child -is [Windows.Forms.Label] -and !$child.AutoSize)) -and $child.Text) {
            $flags = [Windows.Forms.TextFormatFlags]'SingleLine, NoPadding'
            $wide = [Windows.Forms.TextRenderer]::MeasureText($child.Text, $child.Font, [Drawing.Size]::Empty, $flags).Width
            $extra = if ($child -is [Windows.Forms.CheckBox]) { 32 } else { 0 }
            if ($wide + $extra -gt $child.ClientSize.Width + 1) { "$where text does not fit: needs $($wide + $extra) has only $($child.ClientSize.Width)" }
        }
        Get-PanelClipped $child $where
    }
}

function Assert-PanelNoClip([string]$When) {
    $keep = $form.Width
    try {
        foreach ($w in $form.MinimumSize.Width, 820, 860, 912, 1000, 1200, 1600) {
            $form.Width = $w; $form.PerformLayout(); Update-PanelView; $form.PerformLayout()
            $bad = @(Get-PanelClipped $form)
            Assert-PanelLayout ($bad.Count -eq 0) "${When}, window $w wide: $($bad -join ' | ')"
        }
    } finally { $form.Width = $keep; $form.PerformLayout(); Update-PanelView }
}
function Get-PanelScrollers($Control) { foreach ($child in $Control.Controls) { if ($child -is [Windows.Forms.ScrollableControl] -and $child.AutoScroll) { $child }; Get-PanelScrollers $child } }
function Assert-PanelFits([string]$When) {
    $form.PerformLayout()
    $need = Get-PanelNeededHeight
    $frame = $form.Height - $form.ClientSize.Height
    $area = [Windows.Forms.Screen]::FromControl($form).WorkingArea
    Assert-PanelLayout ($form.Height -ge [Math]::Min($need + $frame, $area.Height)) "${When}: window is as tall as its content (need $need, window $($form.Height), screen $($area.Height))"
    if ($need + $frame -le $area.Height) {
        Assert-PanelLayout ($receipts.Height -ge $logMin -and $more.Bottom -le $shell.ClientSize.Height) "${When}: nothing is cut off (log $($receipts.Height), last card ends at $($more.Bottom) of $($shell.ClientSize.Height); form $($form.ClientSize.Height), need $need, top $($top.Height), layout $($layout.Height), more $($more.Height), left $(($leftCol.Controls | ForEach-Object { $_.Height }) -join '/'), right $(($rightCol.Controls | ForEach-Object { $_.Height }) -join '/'))"
    }
    $need
}
Assert-PanelLayout (!$form.AutoScroll -and @(Get-PanelScrollers $form).Count -eq 0) 'no window-level scrollbar'
$need = Assert-PanelFits 'idle'
$idleHeight = $form.Height
Assert-PanelLayout ($need -lt 960) "the whole panel fits a 1080p screen: $need $sizes"
$form.Height += 200; $form.PerformLayout()
Assert-PanelLayout ($receipts.Height -ge $logMin + 190 -and $more.Bottom -le $shell.ClientSize.Height) "a taller window gives the extra height to the log: $($receipts.Height)"
$moreRow.Visible = $true; $moreNote.Visible = $true; Set-PanelFit
$open = Assert-PanelFits 'more options open'
Assert-PanelLayout ($open -gt $need) 'opening more options needs more height'
$moreRow.Visible = $false; $moreNote.Visible = $false; Set-PanelFit
$form.Height = $idleHeight
$stopKind.SelectedIndex = 1; Update-PanelView
Assert-PanelLayout ($stopButtons.Count -eq 4 -and $stopButtons[1].Tag -eq $theme.signal -and $stopButtons[0].Tag -eq $theme.ghost) 'stop-after-buy is a one-click choice'
$stopKind.SelectedIndex = 0; Update-PanelView

$eventDir = Join-Path ([IO.Path]::GetTempPath()) "panel-check-$([guid]::NewGuid().ToString('N'))"
[void][IO.Directory]::CreateDirectory($eventDir)
$name = 'fixture'
$fixture = Join-Path $eventDir "$name.jsonl"
$statusFile = Join-Path $eventDir "$name.status.json"
$session = 'fixture-session'
$identity = @{ sessionId = $session; pid = $PID }
$end = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + 7200000L
function Add-PanelFixture($Event) { [IO.File]::AppendAllText($fixture, (($identity + $Event) | ConvertTo-Json -Compress) + "`n", $script:PanelUtf8) }
function Set-PanelFixtureStatus($Fields) {
    $base = @{ symbol = 'SOXS'; at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); page = 'ok'; positionQuantity = 10; working = 0; price = 42.87; averagePrice = 42.5125; openPnl = 3.58; openPnlPct = 0.84
        tradeTime = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); chart = $true; swingLow = 42.24; swingStart = ([long][Math]::Floor(([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - 95 * 60000) / 180000) * 180000); swingLow5 = 41.9; swingStop5 = 41.78; swingStart5 = ([long][Math]::Floor(([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - 150 * 60000) / 300000) * 300000); barLow = 42.8; rule = $null; sessionEnd = $end }
    foreach ($key in $Fields.Keys) { $base[$key] = $Fields[$key] }
    [IO.File]::WriteAllText($statusFile, (($identity + $base) | ConvertTo-Json -Compress -Depth 8), $script:PanelUtf8)
    $state.checkAt = [datetime]::MinValue
    Read-PanelLiveEvents; Update-PanelView
}

function Save-PanelPreview([string]$Path) {
    $previewWidth = if ($env:PANEL_PREVIEW_WIDTH) { [int]$env:PANEL_PREVIEW_WIDTH } else { 1280 }
    $form.ClientSize = [Drawing.Size]::new((Get-PanelPx $previewWidth), (Get-PanelPx 800))
    $state.chart.live.Clear()

    if (!@($state.chart.bars).Count) { $t0 = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - 240 * 60000; $state.chart.bars = @(foreach ($i in 0..239) { , @(($t0 + $i * 60000), ([Math]::Round(42.87 + 0.55 * ([Math]::Sin($i / 23.0) - [Math]::Sin(239 / 23.0)) - 0.004 * ($i - 239) + 0.08 * [Math]::Sin($i / 3.1), 2))) }) }
    Update-PanelView
    $form.PerformLayout()
    $full = [IO.Path]::GetFullPath($Path)
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($full))
    $create = [Windows.Forms.Control].GetMethod('CreateControl', [Reflection.BindingFlags]'Instance, NonPublic', $null, [type[]]@([bool]), $null)
    $null = $create.Invoke($form, [object[]]@($true))
    $bitmap = [Drawing.Bitmap]::new($form.Width, $form.Height)
    try { $form.DrawToBitmap($bitmap, [Drawing.Rectangle]::new(0, 0, $bitmap.Width, $bitmap.Height)); $bitmap.Save($full, [Drawing.Imaging.ImageFormat]::Png) }
    finally { $bitmap.Dispose() }
    "Panel preview: $full (content needs $(Get-PanelNeededHeight), client $($form.ClientSize.Height), log $($receipts.Height), cards $(($layout.Controls | ForEach-Object { $_.Height }) -join '/'))"
}
function Step-PanelFixture { Read-PanelLiveEvents; Update-PanelView }
try {
    $state.statusPath = Join-Path $eventDir 'panel-status.json'
    Update-PanelView
    Assert-PanelLayout (([IO.File]::ReadAllText($state.statusPath) | ConvertFrom-Json).status -ceq 'unbound') 'never reports ready before attach'
    Add-PanelFixture @{ event = 'ready'; mode = 'live'; symbol = 'SOXS'; liveAuthorized = $true; sessionEnd = $end; lowerLowAvailable = $true; account = '*123'; positionQuantity = 10; working = 0 }
    Add-PanelFixture @{ event = 'bridgeReady' }
    $symbol.Text = 'SOXL'
    Complete-PanelConnection $identity $name $fixture
    Update-PanelView
    Assert-PanelLayout ($symbol.Text -ceq 'SOXS' -and $pill.Text -ceq '● Ready' -and !$problem.Text -and $buy.Enabled -and $close.Enabled -and $priceStop.Enabled -and $lower.Enabled -and $breakout.Enabled -and !$cancel.Enabled) 'ready: everything clickable'
    Assert-PanelLayout ($sessionInfo.Text -match 'rules watched until' -and $activeText.Text -ceq 'No active instructions') 'idle texts'
    $report = [IO.File]::ReadAllText($state.statusPath) | ConvertFrom-Json
    Assert-PanelLayout ($report.status -ceq 'bound' -and $report.symbol -ceq 'SOXS' -and $report.residentPid -eq $PID) 'status file for agents'

    Set-PanelFixtureStatus @{}
    Assert-PanelLayout ($priceLabel.Text -ceq '42.87' -and $priceMeta.Text -match '^Trade \d\d:\d\d:\d\d$' -and $positionLabel.Text -ceq 'Position 10 shares' -and $pnlLabel.Text -ceq "Gain +3.58 (+0.84%)`nAvg cost 42.51" -and $close.Text -ceq 'Sell all 10 shares' -and $buy.Text -ceq 'Buy 10 shares') 'live price, position and button captions'
    Assert-PanelNoClip 'position, no stop'

    $script:PanelLastFillSound = $null
    Read-PanelSessionEvent @{ event = 'fillVerified'; id = 'snd-1'; action = 'buy-one'; side = 'buy'; quantity = 5; sessionId = 'x' } $true
    Assert-PanelLayout ($null -eq $script:PanelLastFillSound) 'replayed fills stay silent'
    Read-PanelSessionEvent @{ event = 'fillVerified'; id = 'snd-2'; action = 'buy-one'; side = 'buy'; quantity = 5; sessionId = 'x' }
    Assert-PanelLayout ($script:PanelLastFillSound -ceq 'buy') "a buy fill plays the buy chime: $script:PanelLastFillSound"
    Read-PanelSessionEvent @{ event = 'fillVerified'; id = 'snd-3'; action = 'lower-low'; quantity = 5; sessionId = 'x' }
    Assert-PanelLayout ($script:PanelLastFillSound -ceq 'sell') "a stop fill without side plays the sell chime: $script:PanelLastFillSound"
    foreach ($side in 'buy', 'sell') {
        $wav = New-PanelToneWav $script:PanelFillTones[$side]
        $player = New-Object Media.SoundPlayer; $player.Stream = New-Object IO.MemoryStream(, $wav); $player.Load(); $player.Dispose()
        Assert-PanelLayout ($wav.Length -gt 20000 -and [Text.Encoding]::ASCII.GetString($wav, 0, 4) -ceq 'RIFF') "$side chime is a valid WAV ($($wav.Length) bytes)"
    }

    $past = [DateTimeOffset]::UtcNow.AddMinutes(-137)
    foreach ($at in $past.ToString('o'), $past.ToUnixTimeMilliseconds(), $past.UtcDateTime) {
        Add-PanelLog 'Time test' $at
        Assert-PanelLayout (@($receipts.Items | Where-Object { $_ -ceq "$($past.LocalDateTime.ToString('HH:mm:ss'))  Time test" }).Count -ge 1) "log uses the event's own time ($($at.GetType().Name)): $($receipts.Items -join ' | ')"
    }

    Assert-PanelLayout ($guard.Text -ceq 'No stop set' -and $state.guardAlarm) "no-stop warning is armed: [$($guard.Text)] $($state.guardAlarm)"
    $seenColors = @(foreach ($k in 1..12) { Step-PanelGuardBlink; $guard.ForeColor.ToArgb(); Start-Sleep -Milliseconds 120 }) | Select-Object -Unique
    Assert-PanelLayout ($seenColors.Count -eq 2 -and $seenColors -contains $theme.red.ToArgb()) "no-stop warning blinks red: $($seenColors -join ',')"

    $mark3 = @($script:PanelLevels | Where-Object { $_.minutes -eq 3 }); $mark5 = @($script:PanelLevels | Where-Object { $_.minutes -eq 5 })
    Assert-PanelLayout ($mark3.Count -eq 1 -and $mark3[0].price -eq 42.24 -and $null -ne $mark3[0].from -and $mark3[0].color -eq $theme.low3 -and !$mark3[0].armed) 'the 3-minute stop level is a blue mark at its pivot'
    Assert-PanelLayout ($mark5.Count -eq 1 -and $mark5[0].price -eq 41.78 -and $mark5[0].color -eq $theme.low5) 'the 5-minute stop level is a purple mark at its pivot'

    $cost = @($script:PanelLevels | Where-Object { $_.cost })
    Assert-PanelLayout ($cost.Count -eq 1 -and [Math]::Round($cost[0].price, 2) -eq 42.51 -and $cost[0].color -eq $theme.signal) "the average cost is an orange line: $($cost.Count) $($cost.price) $($cost.color) / levels $($script:PanelLevels.Count) avg $($state.status.averagePrice) pos $($state.status.positionQuantity)"
    $savedBars = $state.chart.bars
    $tb = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - 60 * 60000
    $state.chart.bars = @(foreach ($i in 0..59) { , @(($tb + $i * 60000), ([Math]::Round(42.3 + 0.6 * [Math]::Sin($i / 7.0), 2))) })
    $bmp = [Drawing.Bitmap]::new([Math]::Max(200, $chart.Width), [Math]::Max(120, $chart.Height)); $cg = [Drawing.Graphics]::FromImage($bmp)
    try { Show-PanelChart $chart $cg } finally { $cg.Dispose(); $bmp.Dispose() }
    $state.chart.bars = $savedBars
    $tips = @($script:PanelChartHits | ForEach-Object { $_.text })
    Assert-PanelLayout ((@($tips -match '^Entry cost 42\.51').Count -ge 1) -and (@($tips -match '^3-min low stop 42\.24').Count -ge 1) -and (@($tips -match '^5-min low stop 41\.78').Count -ge 1)) "chart lines explain themselves on hover: $($tips -join ' | ')"
    $costHit = @($script:PanelChartHits | Where-Object { $_.text -match '^Entry cost' })[0]
    Assert-PanelLayout ((Get-PanelChartTipAt ([Drawing.Point]::new([int]($costHit.rect.X + $costHit.rect.Width / 2), [int]$costHit.y))) -match '^Entry cost') 'hovering the orange line names it'
    Assert-PanelLayout ($chart.Width -ge $quote.Width * 1.6) "the minute chart gets most of the price card: chart $($chart.Width), quote $($quote.Width)"

    $keepBars = $state.chart.bars; $state.chart.live.Clear(); $state.chart.minutes = 1
    $t0 = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - 240 * 60000
    $state.chart.bars = @(foreach ($i in 0..239) { , @(($t0 + $i * 60000), ([Math]::Round(42.87 + 0.55 * ([Math]::Sin($i / 23.0) - [Math]::Sin(239 / 23.0)) - 0.004 * ($i - 239) + 0.08 * [Math]::Sin($i / 3.1), 2))) })
    $all = @(Get-PanelChartPoints); $full = $all[-1][0] - $all[0][0]
    Assert-PanelLayout ($null -ne $script:PanelWheel -and $null -eq $state.chart.span -and $all.Count -eq 240) "the wheel filter is on and the chart starts at its default window: $($all.Count) points"
    $seen = @(Get-PanelChartWindow $all)
    Assert-PanelLayout ([Math]::Abs($seen[0][0] - ($all[-1][0] - 60 * 60000)) -lt 1 -and $seen[-1][0] -eq $all[-1][0]) 'the default window is the last 60 one-minute candles'
    Set-PanelChartZoom 120
    $seen = @(Get-PanelChartWindow $all)
    Assert-PanelLayout ([Math]::Abs($state.chart.span - 48 * 60000) -lt 1 -and $seen[-1][0] -eq $all[-1][0] -and $seen[-1][1] -eq $all[-1][1] -and [Math]::Abs($seen[0][0] - ($all[-1][0] - $state.chart.span)) -lt 1) "one notch in keeps the latest price at the right edge: span $($state.chart.span)"
    foreach ($n in 1..10) { Set-PanelChartZoom 120 }
    if ($PreviewPath) { Save-PanelPreview ([IO.Path]::ChangeExtension($PreviewPath, $null).TrimEnd('.') + '-zoom.png') }
    foreach ($n in 1..20) { Set-PanelChartZoom 120 }
    Assert-PanelLayout ($state.chart.span -eq 600000 -and @(Get-PanelChartWindow $all).Count -ge 2) "zoom in stops at ten candles: $($state.chart.span)"
    foreach ($n in 1..40) { Set-PanelChartZoom -120 }
    Assert-PanelLayout ([double]::IsInfinity([double]$state.chart.span) -and @(Get-PanelChartWindow $all).Count -eq 240) 'zooming all the way out shows everything'

    $T = [long]1796429700000
    $pts = @((ConvertTo-PanelBar $T 10 9.5 10.4 9.2), (ConvertTo-PanelBar ($T + 60000) 10.6 10 10.9 9.9), @(($T + 120000), 10.3)) + @(foreach ($i in 3..5) { , @(($T + $i * 60000), (11 + $i / 10)) })
    $c3 = @(Get-PanelCandles $pts 3)
    Assert-PanelLayout ($c3.Count -eq 2 -and $c3[0].t -eq $T -and $c3[0].o -eq 9.5 -and $c3[0].h -eq 10.9 -and $c3[0].l -eq 9.2 -and $c3[0].c -eq 10.3 -and $c3[1].t -eq $T + 180000 -and $c3[1].c -eq 11.5) "three one-minute bars fold into one 3-minute candle: $($c3[0] | ConvertTo-Json -Compress)"
    Assert-PanelLayout (@(Get-PanelCandles $pts 5).Count -eq 2 -and @(Get-PanelCandles $pts 1).Count -eq 6) 'five- and one-minute candles'
    Set-PanelChartMinutes 5
    Assert-PanelLayout ($state.chart.minutes -eq 5 -and $null -eq $state.chart.span -and (Get-PanelChartDefaultSpan) -eq 300 * 60000) 'switching to 5 minutes resets the window to 60 candles'
    $bmp = [Drawing.Bitmap]::new([Math]::Max(200, $chart.Width), [Math]::Max(120, $chart.Height))
    try { $chart.DrawToBitmap($bmp, [Drawing.Rectangle]::new(0, 0, $bmp.Width, $bmp.Height)) } finally { $bmp.Dispose() }
    Assert-PanelLayout (@($script:PanelChartTabs).Count -eq 3 -and (@($script:PanelChartTabs | ForEach-Object { $_.minutes }) -join ',') -ceq '1,3,5' -and $script:PanelChartTabs[1].rect.Left -gt $script:PanelChartTabs[0].rect.Right - 1) 'the chart draws its 1/3/5 tabs'
    Set-PanelChartMinutes 1
    $state.chart.trades = @(, @(([long]$all[-1][0] + 120000), 42.5)); $state.chart.live.Clear()
    Assert-PanelLayout (@(Get-PanelChartPoints)[-1][1] -eq 42.5 -and @(Get-PanelChartPoints).Count -eq $all.Count + 1) 'trade-built bars after the last Schwab bar are drawn'

    $state.chart.trades = @(foreach ($i in 0..5) { , @(([long]$all[-1][0] + 3 * 3600000 + $i * 60000), 43.0) })
    $shown = @(Get-PanelChartPoints)
    Assert-PanelLayout ($shown.Count -eq 6 -and $shown[0][0] -eq [long]$all[-1][0] + 3 * 3600000) "only the session after a long break is drawn: $($shown.Count)"
    $state.chart.trades = @(foreach ($i in 0..2) { , @(([long]$all[-1][0] + 3 * 3600000 + $i * 60000), 43.0) })
    Assert-PanelLayout (@(Get-PanelChartPoints).Count -eq $all.Count + 3) 'a too-short new session keeps the old one'
    $state.chart.trades = @()
    Set-PanelChartZoom 240; $state.chart.symbol = 'XX'; Step-PanelChart
    Assert-PanelLayout ($null -eq $state.chart.span) 'a new symbol resets the zoom'
    $state.chart.symbol = $state.binding.symbol; $state.chart.bars = $keepBars
    Assert-PanelLayout ($lowerInfo.Text -ceq 'Reference low 42.24 · sells below it') 'lower-low shows its reference before arming'
    if ($PreviewPath) {
        $quantity.Text = '20'; $stopKind.SelectedIndex = 3; $stopPrice.Text = '41.80'; $threshold.Text = '42.20'
        Add-PanelLog 'Filled: Buy 20 shares (market order)'
        Add-PanelLog 'Broker rejected the order (market order): Account equity is below $2000, so orders are limited to cash in the account. Resending as a limit order'
        Save-PanelPreview ([IO.Path]::ChangeExtension($PreviewPath, $null).TrimEnd('.') + '-idle.png')
        $quantity.Text = '1'; $stopKind.SelectedIndex = 0; $stopPrice.Clear(); $threshold.Clear(); $receipts.Items.Clear()
    }
    Set-PanelFixtureStatus @{ price = 42.1 }
    Assert-PanelLayout ($lowerInfo.Text -match 'making new lows below it') 'already-below hint'
    Set-PanelFixtureStatus @{ chart = $false; swingLow = $null }
    Assert-PanelLayout ($lowerInfo.Text -match 'No candles\. Click "Repair" below' -and !$lower.Enabled -and $priceStop.Enabled -and $repair.Enabled -and $repair.Text -ceq 'Repair') 'no bars on an old executor: lower-low off, price stop still on, repair offered'

    $state.binding | Add-Member -NotePropertyName pageRepair -NotePropertyValue $true -Force
    Update-PanelView
    Assert-PanelLayout ($lower.Enabled) 'no bars on a self-healing executor: lower-low can still be armed'
    $state.binding.pageRepair = $false
    $state.repair = @{ auto = $false }
    Update-PanelView
    Assert-PanelLayout (!$repair.Enabled -and $repair.Text -ceq 'Repairing…' -and $restart.Enabled) 'repair shows progress and cannot be double-clicked'
    $state.repair = $null
    Update-PanelView
    Set-PanelFixtureStatus @{ positionQuantity = 0 }
    Assert-PanelLayout ($positionLabel.Text -ceq 'Flat' -and !$close.Enabled -and !$priceStop.Enabled -and !$lower.Enabled -and $buy.Enabled -and $close.Text -ceq 'Sell all') 'flat: nothing to sell, buying allowed'
    Set-PanelFixtureStatus @{ working = 2 }
    Assert-PanelLayout ($pill.Text -ceq '● Open orders' -and $problem.Text -match '2 unfilled order\(s\)' -and $problem.Text -match 'Orders on other symbols do not matter' -and !$buy.Enabled -and !$close.Enabled) 'working orders explain themselves'

    Set-PanelFixtureStatus @{ working = 0; otherWorking = 3 }
    Assert-PanelLayout ($pill.Text -cne '● Open orders' -and $buy.Enabled) 'orders on other symbols do not block this one'
    Set-PanelFixtureStatus @{ working = $null; otherWorking = $null }
    Assert-PanelLayout ($pill.Text -cne '● Open orders' -and $buy.Enabled) 'an unknown count does not block; the executor counts again when ordering'
    Set-PanelFixtureStatus @{ page = 'wrong tab/symbol' }
    Assert-PanelLayout ($pill.Text -ceq '● Ready' -and $problem.Text -match 'switched back to SOXS automatically' -and $buy.Enabled -and $close.Enabled -and $lower.Enabled) 'a page that merely moved to another view does not block trading'
    Set-PanelFixtureStatus @{ page = 'narrow layout' }
    Assert-PanelLayout ($pill.Text -ceq '● Ready' -and $problem.Text -match 'narrow view' -and $problem.Text -match 'widened automatically' -and $buy.Enabled -and $close.Enabled -and $lower.Enabled) 'a page squeezed into the narrow layout does not block trading'

    Set-PanelFixtureStatus @{ page = 'account identity mismatch' }
    Assert-PanelLayout ($pill.Text -ceq '● Page problem' -and $pill.ForeColor -eq $theme.amber -and $problem.Text -ceq 'Trading page now: the account was switched. The backend will fix it first when an order is placed.' -and $buy.Enabled -and $close.Enabled -and $priceStop.Enabled -and $lower.Enabled -and $breakout.Enabled) "broken broker page is visible but does not block: [$($pill.Text)] [$($problem.Text)] buy=$($buy.Enabled) close=$($close.Enabled)"
    Assert-PanelNoClip 'page not ok hint'
    if ($PreviewPath) { Save-PanelPreview ([IO.Path]::ChangeExtension($PreviewPath, $null).TrimEnd('.') + '-page.png') }
    foreach ($page in 'positions table not proven loaded', 'unverified order book', 'page data frozen', 'reload unconfirmed') {
        Set-PanelFixtureStatus @{ page = $page }
        Assert-PanelLayout ($pill.Text -ceq '● Page problem' -and $problem.Text -match '^Trading page now: .+\. The backend will fix it first when an order is placed\.$' -and $buy.Enabled -and $close.Enabled -and $priceStop.Enabled) "page '$page' only reminds: [$($problem.Text)]"
    }

    Set-PanelFixtureStatus @{ page = 'thinkorswim is logged out; sign in again in the dedicated Chrome' }
    Assert-PanelLayout ($pill.Text -ceq '● Logged out' -and $pill.ForeColor -eq $theme.red -and $problem.Text -match 'sign in again' -and !$buy.Enabled -and !$close.Enabled -and !$priceStop.Enabled -and !$breakout.Enabled) "logged out greys trading: [$($pill.Text)] [$($problem.Text)]"
    Assert-PanelNoClip 'logged out'
    Set-PanelFixtureStatus @{ price = $null }
    Assert-PanelLayout ($priceLabel.Text -ceq '—' -and $priceMeta.Text -match 'No quote right now') 'no quote'
    Set-PanelFixtureStatus @{}

    Add-PanelFixture @{ event = 'received'; mode = 'live'; symbol = 'SOXS'; id = 'watch'; action = 'lower-low' }
    Step-PanelFixture
    Assert-PanelLayout ($activeText.Text -match '3-min low stop: waiting for a confirmed low  ·  Watching' -and $cancel.Enabled -and $buy.Enabled -and $buy.Text -match '^Add' -and !$breakout.Enabled -and $close.Enabled -and !$priceStop.Enabled -and
        $stopLabel.Text -ceq '' -and $state.adding) 'armed rule: cancel, sell-all and add-on buy stay available'

    Add-PanelFixture @{ event = 'received'; mode = 'live'; symbol = 'SOXS'; id = 'more'; action = 'buy-one'; quantity = 15 }
    Step-PanelFixture
    Assert-PanelLayout ($activeText.Text -match 'Watching' -and $activeText.Text -match 'Buy 15 shares  ·  Placing order' -and !$buy.Enabled -and !$cancel.Enabled -and !$close.Enabled) 'add-on buy in flight locks the other buttons'
    Add-PanelFixture @{ event = 'fillVerified'; mode = 'live'; id = 'more'; quantity = 15 }
    Add-PanelFixture @{ event = 'result'; status = 'fill-verified'; id = 'more'; stopKept = 'watch' }
    Step-PanelFixture
    Assert-PanelLayout ($state.pending.Count -eq 1 -and $activeText.Text -match '3-min low stop' -and $buy.Enabled -and $cancel.Enabled -and $close.Enabled -and
        ($receipts.Items -join "`n") -match 'Position added: the original stop keeps watching') 'after the add-on fills the stop keeps watching'
    Add-PanelFixture @{ event = 'reference'; mode = 'live'; id = 'watch'; referenceLow = 42.24 }
    Step-PanelFixture
    Assert-PanelLayout ($activeText.Text -match 'sell all below 42.24') 'reference low shown on the armed rule'
    Set-PanelFixtureStatus @{ rule = @{ id = 'watch'; action = 'lower-low'; reference = 42.31; triggered = $false } }
    Assert-PanelLayout ($activeText.Text -match 'sell all below 42.31') 'reference follows the live status'
    Set-PanelFixtureStatus @{ chart = $false; swingLow = $null; rule = @{ id = 'watch'; action = 'lower-low'; reference = 42.31; triggered = $false } }
    Assert-PanelLayout ($pill.Text -ceq '● Stop inactive' -and $activeText.Text -match 'Cannot read SOXS candles right now; this stop is not working' -and $activeText.ForeColor -eq $theme.red -and $cancel.Enabled -and $close.Enabled) 'an armed lower-low without bars is shown as not protecting'
    Assert-PanelNoClip 'stop not protecting'
    Assert-PanelLayout ($activeText.Text -match 'this stop is not working \(this layer of protection is off\)\. If it is not back within a minute, click "Repair" below\.$' -and $activeText.Text -notmatch 'repairing automatically') 'old backend (no chartFix): no claim that a repair is running'

    $blindRule = @{ id = 'watch'; action = 'lower-low'; reference = 42.31; triggered = $false }
    foreach ($case in @(
            @{ state = 'manual'; preferred = 'opend'; hint = 'The source of candles is manually set to "OpenD", so the backend does not repair TradingView automatically: pick another source or click "Repair"' },
            @{ state = 'none'; hint = 'The backend does not repair this case automatically; look at TradingView or click "Repair"' },
            @{ state = 'repairing'; kind = 'open'; hint = 'The backend is switching the chart in TradingView (up to 1 min); the stop recovers by itself once candles return' },
            @{ state = 'repairing'; kind = 'relaunch'; hint = 'The backend is reopening TradingView (up to 5 min); the stop recovers by itself once candles return' },
            @{ state = 'waiting'; problem = 'TV_PORT_DOWN'; retryInMs = 840000; failures = 2; hint = 'The backend just failed to reopen TradingView (failures in a row: 2), about 14 min until the next try; if you cannot wait, click "Repair"' })) {
        Set-PanelFixtureStatus @{ chart = $false; swingLow = $null; rule = $blindRule; chartFix = $case }
        Assert-PanelLayout ($pill.Text -ceq '● Stop inactive' -and $activeText.ForeColor -eq $theme.red -and
            $activeText.Text.EndsWith("Cannot read SOXS candles right now; this stop is not working (this layer of protection is off). $($case.hint).")) "blind line follows the backend repair state ($($case.state)): [$($activeText.Text)]"
        Assert-PanelNoClip "stop not protecting ($($case.state))"
    }
    if ($PreviewPath) { Save-PanelPreview ([IO.Path]::ChangeExtension($PreviewPath, $null).TrimEnd('.') + '-blind.png') }
    $state.blindSince = [datetime]::UtcNow.AddMinutes(-30); $state.repairAuto = [datetime]::MinValue
    Step-PanelRepair
    Assert-PanelLayout ($null -eq $state.repair) 'a blind stop never makes the panel run the manual repair by itself'
    Set-PanelFixtureStatus @{ rule = @{ id = 'watch'; action = 'lower-low'; reference = 42.31; triggered = $false } }
    Assert-PanelLayout ($pill.Text -ceq '● Ready' -and $activeText.Text -notmatch 'not working') 'bars back: warning gone'
    if ($PreviewPath) {
        $quantity.Text = '10'; $threshold.Text = '42.20'; $breakoutThreshold.Text = '43.93'
        Add-PanelLog 'Filled: Buy 10 shares'
        Save-PanelPreview $PreviewPath
        $quantity.Text = '1'; $threshold.Clear(); $breakoutThreshold.Clear()
    }

    $privacy.Checked = $true
    Update-PanelView
    Assert-PanelLayout ($positionLabel.Text -ceq 'Position * shares' -and $sessionInfo.Text -match 'Account \* ·' -and $sessionInfo.Text -notmatch '123' -and $pnlLabel.Text -notmatch '3\.58' -and $pnlLabel.Text -match '0\.84%' -and $priceLabel.Text -ceq '42.87' -and $quantity.PasswordChar -eq [char]'*' -and (Test-PanelShown $qtyMask) -and $qtyMask.Text -ceq '*') 'privacy hides shares, account and P&L amount'
    Assert-PanelNoClip 'privacy on'
    if ($PreviewPath) { Save-PanelPreview ([IO.Path]::ChangeExtension($PreviewPath, $null).TrimEnd('.') + '-privacy.png') }
    $privacy.Checked = $false
    Update-PanelView
    Assert-PanelLayout (!(Test-PanelShown $qtyMask)) 'quantity mask gone when privacy is off'

    $fits = @($privacy, $topmost | Where-Object { [Windows.Forms.TextRenderer]::MeasureText($_.Text, $_.Font).Width + 26 + 6 -le $_.Width }).Count -eq 2
    Assert-PanelLayout ($fits -and $statusSide.Left -ge 0 -and $toggles.Left -ge 0 -and $privacy.Left -ge 0) "toggles fully visible (statusSide $($statusSide.Left), toggles $($toggles.Left), privacy $($privacy.Left), box $($statusBox.Width))"

    Assert-PanelLayout ((Get-PanelSwitchRowWidth) + $stack.Left -le $symbolRow.ClientSize.Width + 1) "recent symbol chips fit in the left column ($(Get-PanelSwitchRowWidth) + $($stack.Left) of $($symbolRow.ClientSize.Width); switch $($switch.Width) [$($switch.Text)], chips $(($recentButtons | ForEach-Object { "$($_.Text):$(Test-PanelShown $_):$($_.Width)" }) -join ' '), pad $($symbolRow.Padding.Right))"

    $before = $receipts.Items.Count
    foreach ($n in 1..30) { Add-PanelLog "3-min stop level → 42.$n (test record $n)" }
    $m = Get-PanelLogScroll
    Assert-PanelLayout ($receipts.Width -gt $logHost.ClientSize.Width -and $logBar.Right -eq $logHost.ClientSize.Width -and $logBar.Width -eq $script:PanelLogBarWidth -and $m.total -gt $m.view -and $receipts.TopIndex -eq 0 -and $m.y -eq 2) "log overflow: native scrollbar clipped, custom bar at the top (list $($receipts.Width), host $($logHost.ClientSize.Width), thumb $($m.y)+$($m.thumb)/$($m.track))"
    Assert-PanelLayout ([string]$receipts.Items[0] -match 'test record 30\)' -and [string]$receipts.Items[29] -match 'test record 1\)') "newest first: [$($receipts.Items[0])]"
    if ($PreviewPath) { Save-PanelPreview ([IO.Path]::ChangeExtension($PreviewPath, $null).TrimEnd('.') + '-log.png') }

    Set-PanelLogOffset 1e9
    $reading = $receipts.TopIndex; $seen = [string]$receipts.Items[$reading]
    Assert-PanelLayout ($reading -gt 0 -and (Get-PanelLogScroll).y -gt 2) "the custom bar scrolls down: $reading"
    Add-PanelLog 'New record A'
    Assert-PanelLayout ([string]$receipts.Items[0] -match 'New record A' -and [string]$receipts.Items[$receipts.TopIndex] -ceq $seen) "reading old records: a new one goes on top, the view does not jump ($($receipts.TopIndex))"

    Set-PanelLogOffset 0
    Add-PanelLog ('New record B, a very very long one, ' * 6)
    Assert-PanelLayout ($receipts.TopIndex -eq 0 -and [string]$receipts.Items[0] -match 'New record B') 'at the top: the new record is the first line'

    Add-PanelLog 'Ready: sort test'
    Add-PanelLog 'Earlier replayed record' ([DateTime]::Now.AddMinutes(-7))
    Assert-PanelLayout ([string]$receipts.Items[0] -match 'Ready: sort test' -and [string]$receipts.Items[1] -match 'New record B' -and @($receipts.Items | Where-Object { $_ -match 'Earlier replayed record' }).Count -eq 1 -and [string]$receipts.Items[0] -notmatch 'Earlier') "replayed older records go below the newest line: [$($receipts.Items[0])] [$($receipts.Items[1])]"
    $receipts.Items.Remove(@($receipts.Items | Where-Object { $_ -match 'Earlier replayed record' })[0])
    while ($receipts.Items.Count -gt $before) { $receipts.Items.RemoveAt(0) }
    $receipts.TopIndex = 0
    Assert-PanelLayout ($positionLabel.Text -ceq 'Position 10 shares' -and $sessionInfo.Text -match '\*123' -and $quantity.PasswordChar -eq [char]0) 'privacy off restores the numbers'
    Add-PanelFixture @{ event = 'signal'; mode = 'live'; id = 'watch'; quantity = 10 }
    Add-PanelFixture @{ event = 'dispatched'; mode = 'live'; id = 'watch'; quantity = 10; limit = 42.2 }
    Step-PanelFixture
    Assert-PanelLayout ($activeText.Text -match 'Sent; waiting for fill' -and !$close.Enabled -and !$cancel.Enabled) 'triggered rule cannot be cancelled or overridden'
    Add-PanelFixture @{ event = 'fillVerified'; mode = 'live'; id = 'watch'; quantity = 10 }
    Add-PanelFixture @{ event = 'result'; status = 'fill-verified'; id = 'watch' }
    Step-PanelFixture
    $logText = $receipts.Items -join "`n"
    Assert-PanelLayout ($state.pending.Count -eq 0 -and $logText -match 'Now watching: 3-min low stop' -and $logText -match 'Triggered! 3-min low stop → ordering 10 shares' -and $logText -match 'Sent: 3-min low stop 10 shares, limit 42.20' -and $logText -match 'Filled: 3-min low stop 10 shares') 'the log reads like a story'
    Assert-PanelLayout ($logText -notmatch '\[watch\]' -and $logText -notmatch 'sessionId|pipe|intent') 'no ids or jargon in the log'

    Add-PanelFixture @{ event = 'received'; mode = 'live'; symbol = 'SOXS'; id = 'buy1'; action = 'breakout-one'; quantity = 3; threshold = 43.93 }
    Step-PanelFixture
    Clear-PanelBinding
    Complete-PanelConnection $identity $name $fixture
    Update-PanelView
    Assert-PanelLayout ($null -eq $state.task -and $activeText.Text -match 'Breakout buy: above 43.93, buy 3 shares  ·  Watching' -and $cancel.Enabled) 'reattach restores the armed rule'

    Add-PanelFixture @{ event = 'signal'; mode = 'live'; id = 'buy1'; quantity = 3 }
    Add-PanelFixture @{ event = 'fillVerified'; mode = 'live'; id = 'buy1'; quantity = 3 }
    Add-PanelFixture @{ event = 'received'; mode = 'live'; symbol = 'SOXS'; id = 'after'; parentId = 'buy1'; action = 'stop-one'; threshold = 43.6 }
    Step-PanelFixture
    Assert-PanelLayout ($activeText.Text -ceq 'SOXS  Price stop: sell all below 43.60  ·  Watching' -and $cancel.Enabled -and $close.Enabled) 'chained stop replaces its finished buy'
    Add-PanelFixture @{ event = 'result'; status = 'cancelled'; id = 'c1'; cancelled = 'after' }
    Add-PanelFixture @{ event = 'result'; status = 'fill-verified'; id = 'buy1'; stopId = 'after'; stopStatus = 'superseded' }
    Step-PanelFixture
    Assert-PanelLayout ($state.pending.Count -eq 0 -and $buy.Enabled -and $buy.Text -match '^Buy' -and $stopLabel.Text -ceq 'Auto stop' -and ($receipts.Items -join "`n") -match 'Rule cancelled') 'cancel clears the rule'
    Add-PanelFixture @{ event = 'result'; status = 'expired-position-needs-attention'; id = 'unrelated' }
    Step-PanelFixture
    Assert-PanelLayout (!$state.blocked.ContainsKey($session) -and $buy.Enabled) 'an expired rule does not lock the panel'

    $symbol.Text = 'soxl'
    Update-PanelView
    Assert-PanelLayout ($symbol.Text -eq 'SOXL' -and $pill.Text -ceq '● On SOXS' -and $problem.Text -match 'change to SOXL' -and $switch.Enabled -and !$buy.Enabled -and !$close.Enabled) "typing another ticker disables trading until switched: [$($symbol.Text)] [$($pill.Text)] [$($problem.Text)] sw=$($switch.Enabled) buy=$($buy.Enabled) close=$($close.Enabled)"
    $symbol.Text = 'SOXS'
    Update-PanelView
    Assert-PanelLayout ($buy.Enabled -and $switch.Enabled -and $switch.Text -ceq 'SOXL') "back on the connected ticker, one click away from the other one: [$($switch.Text)]"

    $pill.Text = '● Page problem'; $form.PerformLayout()
    Assert-PanelLayout ($symbolRow.Right -le $clockBox.Left -and $statusSide.Right -le $statusBox.ClientSize.Width -and $statusBox.Right -le $top.ClientSize.Width - $top.Padding.Right + 1) "the mission bar fits with the longer button: symbol ends at $($symbolRow.Right) (clock starts $($clockBox.Left)), status ends at $($statusBox.Right) of $($top.ClientSize.Width)"
    Update-PanelView

    $state.pending['delivery-late'] = @{ id='delivery-late'; phase='unknown'; symbol='SOXS'; action='buy-one' }
    $state.blocked[$session] = 'Delivery not verified yet'
    Set-PanelFixtureStatus @{ reconcile=$false }
    Step-PanelFixture
    Assert-PanelLayout ($state.blocked.ContainsKey($session) -and !$buy.Enabled) 'missing log ID retains delivery lock despite reconcile=false'
    Add-PanelFixture @{event='received';id='delivery-late';mode='live';symbol='SOXS';action='buy-one'}
    Add-PanelFixture @{event='result';id='delivery-late';status='fill-verified'}
    Step-PanelFixture
    Assert-PanelLayout (!$state.blocked.ContainsKey($session)) 'late explicit receipt clears delivery lock'

    $state.pending['delivery-claimed'] = @{ id = 'delivery-claimed'; phase = 'unknown'; symbol = 'SOXS'; action = 'buy-one'; quantity = 5; unknownAt = [datetime]::UtcNow.AddSeconds(-40) }
    $state.blocked[$session] = 'Delivery not verified yet'
    Set-PanelFixtureStatus @{ delivery = @{ error = $null; records = @{ 'SOXS:buy-one' = @{ id = 'delivery-claimed'; action = 'buy-one'; symbol = 'SOXS'; received = $false; triggered = $false; disconnected = $false } } } }
    Step-PanelFixture
    Assert-PanelLayout ($state.blocked.ContainsKey($session) -and $state.pending.Contains('delivery-claimed') -and !$buy.Enabled -and $problem.Text -match 'has reached the backend') "claimed by the backend: keep waiting for its receipt: [$($problem.Text)]"
    $state.pending.Remove('delivery-claimed')

    $state.pending['delivery-lost'] = @{ id = 'delivery-lost'; phase = 'unknown'; symbol = 'SOXS'; action = 'buy-one'; quantity = 5; unknownAt = [datetime]::UtcNow.AddSeconds(-31) }
    $state.blocked[$session] = 'Delivery not verified yet'
    Set-PanelFixtureStatus @{ delivery = @{ error = $null; records = @{} } }
    Step-PanelFixture
    Assert-PanelLayout (!$state.blocked.ContainsKey($session) -and !$state.pending.Contains('delivery-lost') -and $buy.Enabled -and ($receipts.Items -join "`n") -match 'did not reach the backend.+you can click again') 'not delivered after 30 s with the backend alive: unlock and say so'

    $state.pending['delivery-wait'] = @{ id = 'delivery-wait'; phase = 'unknown'; symbol = 'SOXS'; action = 'buy-one'; quantity = 5; unknownAt = [datetime]::UtcNow.AddSeconds(-5) }
    $state.blocked[$session] = 'Delivery not verified yet'
    Step-PanelFixture
    Assert-PanelLayout ($state.blocked.ContainsKey($session) -and $state.pending.Contains('delivery-wait') -and $problem.Text -match 'looking up the command ID') "under 30 s: still looking: [$($problem.Text)]"
    $state.pending.Remove('delivery-wait'); $state.blocked.Remove($session)
    Set-PanelFixtureStatus @{}

    Add-PanelFixture @{ event = 'received'; mode = 'live'; symbol = 'SOXS'; id = 'risky'; action = 'close-all' }
    Add-PanelFixture @{ event = 'result'; status = 'reconcile'; id = 'risky'; reconciliationRequired = $true }
    Step-PanelFixture
    Assert-PanelLayout ($pill.Text -ceq '● Needs review' -and $problem.Text -match 'not verified yet' -and !$buy.Enabled -and !$close.Enabled -and $restart.Enabled) 'unverified send locks trading and says what to do'

    Set-PanelFixtureStatus @{ reconcile = $true }
    Assert-PanelLayout ($pill.Text -ceq '● Needs review' -and !$buy.Enabled) 'status reconcile=true keeps the lock'
    Set-PanelFixtureStatus @{ reconcile = $false; at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + 2000 }
    Assert-PanelLayout ($pill.Text -cne '● Needs review' -and $buy.Enabled -and !$state.blocked.ContainsKey($session) -and @($state.pending.Values | Where-Object { $_.phase -ceq 'reconcile' }).Count -eq 0) "backend reconciled (status file) unlocks the panel by itself: [$($pill.Text)]"

    Set-PanelFixtureStatus @{ reconcile = $true }
    Assert-PanelLayout ($pill.Text -ceq '● Needs review' -and !$buy.Enabled -and $problem.Text -match 're-reading orders and the position automatically') "status-only reconcile lock explains itself: [$($problem.Text)]"
    Set-PanelFixtureStatus @{ reconcile = $false }
    Assert-PanelLayout ($buy.Enabled) 'status-only lock clears with the status'

    Add-PanelFixture @{ event = 'received'; mode = 'live'; symbol = 'SOXS'; id = 'risky2'; action = 'close-all' }
    Add-PanelFixture @{ event = 'result'; status = 'reconcile'; id = 'risky2'; reconciliationRequired = $true }
    Set-PanelFixtureStatus @{ reconcile = $true }
    Assert-PanelLayout ($pill.Text -ceq '● Needs review' -and $state.pending.Contains('risky2') -and $state.pending['risky2'].phase -ceq 'reconcile') 'locked again with an order in doubt'
    Add-PanelFixture @{ event = 'serviceStopped' }
    Step-PanelFixture
    Assert-PanelLayout ($pill.Text -ceq '● Disconnected' -and !$buy.Enabled) 'lost executor'
    Assert-PanelLayout (([IO.File]::ReadAllText($state.statusPath) | ConvertFrom-Json).status -ceq 'unknown') 'agents see the loss'
    $state.lastLaunch = [datetime]::UtcNow
    Step-PanelRecover
    Assert-PanelLayout ($null -eq $state.launch) 'waits 45 s after the last launch'

    $state.lastLaunch = [datetime]::UtcNow.AddSeconds(-60)
    Step-PanelRecover
    Assert-PanelLayout ($null -ne $state.launch -and $state.launch.phase -ceq 'spawn' -and $state.launch.symbol -ceq 'SOXS' -and ($receipts.Items -join "`n") -match 're-reads the position and open orders from the broker') 'an order in doubt no longer stops the automatic restart'
    $state.launch = $null

    Clear-PanelBinding
    $state.channel = $name
    Start-PanelLaunch 'spawn'
    Update-PanelView
    Assert-PanelLayout ($state.launch.phase -ceq 'spawn' -and $state.launch.symbol -ceq 'SOXS' -and $pill.Text -ceq '● Starting' -and $problem.Text -match 'Preparing SOXS' -and !$restart.Enabled -and !$symbol.Enabled -and !$buy.Enabled) 'launching'
    $state.launch.phase = 'waiting'
    Receive-PanelLaunchStatus @{ success = $false; noListener = $true; text = '' }
    Assert-PanelLayout ($null -ne $state.launch -and $null -eq $state.binding) 'keeps waiting while the executor is not up yet'
    Receive-PanelLaunchStatus @{ success = $true; text = ($identity | ConvertTo-Json -Compress) }
    Assert-PanelLayout ($null -ne $state.launch -and $null -eq $state.binding) 'a stopped session is not accepted as ready'
    Add-PanelFixture @{ event = 'fatal'; message = 'wrong tab/symbol'; loggedAt = [datetime]::UtcNow.ToString('o') }
    Assert-PanelLayout ((Get-PanelLaunchFailure $state.launch.startedAt $name) -ceq 'wrong tab/symbol') 'startup failure reason comes from the executor log'
    Assert-PanelLayout ($null -eq (Get-PanelLaunchFailure ([datetime]::UtcNow.AddMinutes(5)) $name)) 'old failures are ignored'
    Stop-PanelLaunch 'wrong tab/symbol'
    Update-PanelView
    Assert-PanelLayout ($null -eq $state.launch -and $pill.Text -ceq '● Not ready' -and $problem.Text -match 'Startup failed: The trading page is not on this symbol' -and $restart.Enabled) 'failure is shown in plain words and can be retried'

    $script:PanelDmSent = @()
    $waitSec = { ($state.want.next - [datetime]::UtcNow).TotalSeconds }
    Assert-PanelLayout ($state.want.symbol -ceq 'SOXS' -and $state.want.failures -eq 1 -and [Math]::Abs((& $waitSec) - 60) -lt 5 -and $problem.Text -match 'Retrying in 1 min') "first failure: retry in 1 minute, wanted symbol kept: [$($problem.Text)]"
    Assert-PanelNoClip 'startup failure with retry note'
    $state.launch = @{ phase = 'waiting'; symbol = 'SOXS' }
    Stop-PanelLaunch 'Not ready within 90 seconds.'; Update-PanelView
    Assert-PanelLayout ($state.want.failures -eq 2 -and [Math]::Abs((& $waitSec) - 120) -lt 5 -and $problem.Text -match 'Retrying in 2 min' -and @($script:PanelDmSent).Count -eq 0) 'second failure: 2 minutes, no DM yet'
    Stop-PanelLaunch 'CDP transport unavailable'; Update-PanelView
    Assert-PanelLayout ($state.want.failures -eq 3 -and [Math]::Abs((& $waitSec) - 300) -lt 5 -and @($script:PanelDmSent).Count -eq 1 -and @($script:PanelDmSent)[0] -match 'failed to start 3 times in a row' -and @($script:PanelDmSent)[0] -match 'SOXS') "third failure: 5 minutes and one DM: $(@($script:PanelDmSent) -join ' | ')"
    Stop-PanelLaunch 'CDP transport unavailable'; Update-PanelView
    Assert-PanelLayout ($state.want.failures -eq 4 -and [Math]::Abs((& $waitSec) - 300) -lt 5 -and @($script:PanelDmSent).Count -eq 1) 'later failures: every 5 minutes, no more DMs'
    Step-PanelRetryLaunch
    Assert-PanelLayout ($null -eq $state.task -and $null -eq $state.launch) 'not before the retry time'

    $symbol.Text = 'SOXL'
    $state.want.next = [datetime]::UtcNow.AddSeconds(-1)
    Step-PanelRetryLaunch
    Assert-PanelLayout ($null -ne $state.task -and $state.task.kind -ceq 'status' -and $state.task.retry -eq $true -and $symbol.Text -ceq 'SOXS') 'retry probes the pipe first, with the wanted symbol'
    $deadline = [datetime]::UtcNow.AddSeconds(60)
    while (!$state.task.wait.IsCompleted -and [datetime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 100 }
    Receive-PanelBridge
    Assert-PanelLayout ($null -ne $state.launch -and $state.launch.phase -ceq 'spawn' -and $state.launch.symbol -ceq 'SOXS' -and $symbol.Text -ceq 'SOXS') "no backend on the pipe: launch the wanted symbol: $($state.launch.symbol) [$($symbol.Text)]"
    $state.launch = $null

    Invoke-PanelBridge 'status' ('test-' + [guid]::NewGuid().ToString('N').Substring(0, 16))
    $task = $state.task; $state.task = $null
    try {
        $reply = $task.shell.EndInvoke($task.wait)[0]
        Assert-PanelLayout (!$reply.success -and $reply.noListener) "isolated nonexistent channel: $($reply.text)"
    } finally { $task.shell.Dispose() }

    $fastId = @{ sessionId = 'fixture-fast'; pid = $PID }
    $fastLog = Join-Path $eventDir 'fast.jsonl'
    function Add-PanelFast($Event) { [IO.File]::AppendAllText($fastLog, (($fastId + $Event) | ConvertTo-Json -Compress) + "`n", $script:PanelUtf8) }
    $fastReady = @{ event = 'ready'; mode = 'live'; liveAuthorized = $true; sessionEnd = $end; lowerLowAvailable = $true; account = '*123'; positionQuantity = 0; working = 0; fastSwitch = $true }
    Add-PanelFast ($fastReady + @{ symbol = 'SOXS' })
    Add-PanelFast @{ event = 'bridgeReady' }
    Clear-PanelBinding; $state.launch = $null; $state.blocked.Clear(); $state.channel = 'fast'; $state.other = ''; $state.lastSymbol = ''; $symbol.Text = 'SOXS'
    Complete-PanelConnection $fastId 'fast' $fastLog
    Update-PanelView
    Assert-PanelLayout ($null -eq $state.want -and @($script:PanelDmSent).Count -eq 2 -and @($script:PanelDmSent)[1] -match 'The backend is up') "a successful connect ends the retry loop and says it recovered: $(@($script:PanelDmSent) -join ' | ')"
    Assert-PanelLayout ($pill.Text -ceq '● Ready' -and $switch.Enabled -and $switch.Text -ceq 'SOXL') "ready on SOXS: [$($pill.Text)] [$($switch.Text)]"
    $state.offset = ([IO.FileInfo]$fastLog).Length

    Add-PanelFast @{ event = 'received'; mode = 'live'; symbol = 'SOXS'; id = 'old-stop'; action = 'stop-one'; threshold = 43.6 }
    $state.offset = ([IO.FileInfo]$fastLog).Length
    Invoke-PanelSwitch
    Update-PanelView
    Assert-PanelLayout ($state.launch.phase -ceq 'switch' -and $state.launch.symbol -ceq 'SOXL' -and $state.launch.from.sessionId -ceq 'fixture-fast' -and $symbol.Text -ceq 'SOXL' -and $null -eq $state.binding -and
        $pill.Text -ceq '● Switching' -and $problem.Text -match 'Switching to SOXL' -and !$buy.Enabled -and !$switch.Enabled) "one click starts an in-place switch: [$($state.launch.phase)] [$($pill.Text)] [$($problem.Text)]"
    $state.launch.phase = 'switching'; $state.launch.switchId = 'sw1'; $state.launch.switchUntil = [datetime]::UtcNow.AddSeconds(15); $state.launch.arrived = $false
    Add-PanelFast @{ event = 'switchRequested'; id = 'sw1'; symbol = 'SOXL' }
    Step-PanelLaunch
    Assert-PanelLayout ($state.launch.phase -ceq 'switching' -and !$state.launch.arrived -and $null -eq $state.task) 'waits for the new symbol without polling the pipe'
    Add-PanelFast ($fastReady + @{ symbol = 'SOXL'; switchMs = 2400 })
    Step-PanelLaunch
    Assert-PanelLayout ($state.launch.arrived -and $null -ne $state.task -and $state.task.kind -ceq 'status') 'the new ready row ends the wait'
    $task = $state.task; $state.task = $null
    try { $null = $task.shell.EndInvoke($task.wait) } finally { $task.shell.Dispose() }
    Receive-PanelLaunchStatus @{ success = $true; text = ($fastId | ConvertTo-Json -Compress) }
    Update-PanelView
    Assert-PanelLayout ($null -eq $state.launch -and $state.binding.symbol -ceq 'SOXL' -and $state.pending.Count -eq 0 -and $activeText.Text -ceq 'No active instructions' -and $pill.Text -ceq '● Ready' -and
        $switch.Text -ceq 'SOXS' -and $buy.Enabled -and ($receipts.Items -join "`n") -match 'Ready: SOXL \(fast switch, backend took 2\.4 s\)') "switched in place; the old symbol's rule is gone: [$($pill.Text)] [$($switch.Text)] [$($activeText.Text)] pending=$($state.pending.Count)"

    Add-PanelFast @{ event = 'switchRequested'; id = 'ext'; symbol = 'SOXS' }
    Add-PanelFast ($fastReady + @{ symbol = 'SOXS'; switchMs = 1900 })
    Add-PanelFast @{ event = 'received'; mode = 'live'; symbol = 'SOXS'; id = 'new-stop'; action = 'stop-one'; threshold = 41.5 }
    Step-PanelFixture
    Assert-PanelLayout ($null -eq $state.binding -and $state.launch.phase -ceq 'switching' -and $state.launch.arrived -and $state.launch.symbol -ceq 'SOXS' -and $symbol.Text -ceq 'SOXS' -and $pill.Text -ceq '● Switching' -and
        ($receipts.Items -join "`n") -match 'not requested by this panel') "follows a switch it did not ask for: [$($pill.Text)] [$($symbol.Text)]"
    Step-PanelLaunch
    $task = $state.task; $state.task = $null
    try { $null = $task.shell.EndInvoke($task.wait) } finally { $task.shell.Dispose() }
    Receive-PanelLaunchStatus @{ success = $true; text = ($fastId | ConvertTo-Json -Compress) }
    Update-PanelView
    Assert-PanelLayout ($null -eq $state.launch -and $state.binding.symbol -ceq 'SOXS' -and $switch.Text -ceq 'SOXL' -and $state.pending.Count -eq 1 -and $activeText.Text -match 'Price stop: sell all below 41.50') "attached to the new symbol with its own rule: [$($activeText.Text)]"
    Add-PanelFast @{ event = 'result'; status = 'cancelled'; id = 'c9'; cancelled = 'new-stop' }
    Add-PanelFast @{ event = 'result'; status = 'cancelled'; id = 'new-stop' }
    Step-PanelFixture
    Assert-PanelLayout ($state.pending.Count -eq 0) 'rule cleared'

    Invoke-PanelSwitch
    Assert-PanelLayout ($state.launch.phase -ceq 'switch' -and $state.launch.symbol -ceq 'SOXL') 'switching back is also in place'
    $state.launch.phase = 'switching'; $state.launch.switchId = 'sw2'; $state.launch.switchUntil = [datetime]::UtcNow.AddSeconds(15); $state.launch.arrived = $false
    Add-PanelFast @{ event = 'result'; id = 'sw2'; action = 'switch'; status = 'rejected'; reason = 'an order outcome is unknown; restart instead' }
    Step-PanelLaunch
    Assert-PanelLayout ($state.launch.phase -ceq 'probe' -and $null -eq $state.launch.from -and $null -eq $state.task -and ($receipts.Items -join "`n") -match 'fast switch did not go through') 'a refused switch falls back to a full restart'
    $state.launch.phase = 'switching'; $state.launch.from = @{ sessionId = 'fixture-fast'; log = $fastLog; offset = ([IO.FileInfo]$fastLog).Length }; $state.launch.switchUntil = [datetime]::UtcNow.AddSeconds(-1)
    Step-PanelLaunch
    Assert-PanelLayout ($state.launch.phase -ceq 'probe') 'a switch that never becomes ready falls back after 15 seconds'
    $state.launch.phase = 'switching'; $state.launch.from = @{ sessionId = 'fixture-fast'; log = $fastLog; offset = ([IO.FileInfo]$fastLog).Length }; $state.launch.switchUntil = [datetime]::UtcNow.AddSeconds(15)
    Add-PanelFast @{ event = 'serviceStopped' }
    Step-PanelLaunch
    Assert-PanelLayout ($state.launch.phase -ceq 'spawn') 'an executor that died during the switch is started afresh'
    $state.launch = $null

    Clear-PanelBinding; $symbol.Text = 'SOXL'
    $state.binding = [pscustomobject]($fastId + $fastReady + @{ symbol = 'SOXL' }); $state.log = $fastLog
    Start-PanelLaunch 'probe'
    Assert-PanelLayout ($state.launch.phase -ceq 'probe' -and $null -eq $state.launch.from) 'restart on the same symbol is a full restart'
    $state.launch = $null
    $old = $fastId + $fastReady + @{ symbol = 'SOXL' }; $old.fastSwitch = $false
    $state.binding = [pscustomobject]$old; $state.log = $fastLog; $symbol.Text = 'SOXL'
    Invoke-PanelSwitch
    Assert-PanelLayout ($state.launch.phase -ceq 'probe' -and $state.launch.symbol -ceq 'SOXS') 'an old executor without in-place switching is restarted as before'
    $state.launch = $null; Clear-PanelBinding

    $bothId = @{ sessionId = 'fixture-both'; pid = $PID }
    $bothLog = Join-Path $eventDir 'both.jsonl'
    function Add-PanelBoth($Event) { [IO.File]::AppendAllText($bothLog, (($bothId + $Event) | ConvertTo-Json -Compress) + "`n", $script:PanelUtf8) }
    function Set-PanelBothStatus($Fields) {
        $base = @{ symbol = 'SOXS'; at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); page = 'ok'; positionQuantity = 10; working = 0; price = 42.87
            tradeTime = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); chart = $true; swingLow = 42.24; swingStart = ([long][Math]::Floor(([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - 95 * 60000) / 180000) * 180000); swingLow5 = 41.9; swingStop5 = 41.78; swingStart5 = ([long][Math]::Floor(([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - 150 * 60000) / 300000) * 300000); barLow = 42.8; rule = $null; sessionEnd = $end }
        foreach ($key in $Fields.Keys) { $base[$key] = $Fields[$key] }
        [IO.File]::WriteAllText((Join-Path $eventDir 'both.status.json'), (($bothId + $base) | ConvertTo-Json -Compress), $script:PanelUtf8)
        $state.checkAt = [datetime]::MinValue
        Read-PanelLiveEvents; Update-PanelView
    }
    Add-PanelBoth ($fastReady + @{ symbol = 'SOXS'; stopsTogether = $true; lowerLowMinutes = @(3, 5) })
    Add-PanelBoth @{ event = 'bridgeReady' }
    $state.launch = $null; $state.blocked.Clear(); $state.channel = 'both'; $symbol.Text = 'SOXS'
    Complete-PanelConnection $bothId 'both' $bothLog
    Set-PanelBothStatus @{}
    Assert-PanelLayout ($pill.Text -ceq '● Ready' -and $priceStop.Enabled -and $priceStop.Text -ceq 'Price stop' -and $lower.Enabled -and $lower.Text -ceq '3-min low stop') "idle: both stop buttons as before [$($pill.Text)] [$($priceStop.Text)] [$($lower.Text)]"

    $stopKind.SelectedIndex = 3; Update-PanelView
    Assert-PanelLayout ($stopButtons[1].Tag -eq $theme.signal -and $stopButtons[2].Tag -eq $theme.signal -and $stopButtons[0].Tag -eq $theme.ghost) 'both stop-after-buy choices lit'
    $form.PerformLayout()
    Assert-PanelLayout ($stopPrice.Left -gt $stopButtons[2].Left -and $stopPrice.Right + (Get-PanelPx 9) -le $stopPrice.Parent.Parent.ClientSize.Width - $stopPrice.Parent.Parent.Padding.Right) "the stop-after-buy row still fits: $($stopPrice.Right) of $($stopPrice.Parent.Parent.ClientSize.Width)"
    $stopKind.SelectedIndex = 2; Update-PanelView
    Assert-PanelLayout ($stopButtons[2].Tag -eq $theme.signal -and $stopButtons[1].Tag -eq $theme.ghost) 'lower-low only'

    $stopKind.SelectedIndex = 5; Update-PanelView; $form.PerformLayout()
    Assert-PanelLayout ($stopButtons[1].Tag -eq $theme.signal -and $stopButtons[3].Tag -eq $theme.signal -and $stopButtons[2].Tag -eq $theme.ghost) 'price + 5-minute stop-after-buy lit'
    Assert-PanelLayout ($stopPrice.Left -gt $stopButtons[3].Left -and $stopPrice.Right + (Get-PanelPx 9) -le $stopPrice.Parent.Parent.ClientSize.Width - $stopPrice.Parent.Parent.Padding.Right) "the four-segment row still fits: $($stopPrice.Right) of $($stopPrice.Parent.Parent.ClientSize.Width)"
    Assert-PanelLayout ($lower5.Enabled -and $lower5.Text -ceq '5-min low stop' -and $lowerInfo5.Text -ceq 'Low 41.90 · sell below 41.78') "idle 5-minute button [$($lower5.Text)] [$($lowerInfo5.Text)]"
    $stopKind.SelectedIndex = 0; Update-PanelView
    Assert-PanelLayout ($stopButtons[0].Tag -eq $theme.signal -and $stopButtons[1].Tag -eq $theme.ghost -and $stopButtons[2].Tag -eq $theme.ghost -and $stopButtons[3].Tag -eq $theme.ghost) 'none'

    Add-PanelBoth @{ event = 'received'; mode = 'live'; symbol = 'SOXS'; id = 'w1'; action = 'lower-low' }
    Step-PanelFixture
    Assert-PanelLayout ($priceStop.Enabled -and $priceStop.Text -ceq 'Add price stop' -and !$lower.Enabled -and $lower.Text -ceq '3-min low stop' -and $cancel.Enabled) "a waiting lower-low accepts a price stop on top: [$($priceStop.Text)] $($priceStop.Enabled)"
    Assert-PanelLayout ($lower5.Enabled -and $lower5.Text -ceq 'Switch to 5-min' -and @($script:PanelLevels | Where-Object { $_.minutes -eq 3 -and $_.armed }).Count -eq 1) "a waiting 3-minute low can switch to 5 minutes: [$($lower5.Text)] $($lower5.Enabled)"
    Assert-PanelNoClip 'lower-low waiting'

    Set-PanelBothStatus @{ swingStop = 42.1 }
    Assert-PanelLayout ($bufferButtons[0].Tag -eq $theme.signal -and $bufferButtons[1].Tag -eq $theme.ghost -and !$bufferButtons[1].Enabled -and $lowerInfo.Text -ceq 'Low 42.24 · sell below 42.10' -and
        @($script:PanelLevels | Where-Object { $_.minutes -eq 3 })[0].price -eq 42.1) "old executor: ATR buffer only [$($lowerInfo.Text)]"
    $state.binding | Add-Member -NotePropertyName lowerLowBuffer -NotePropertyValue @('atr', 'none') -Force
    Update-PanelView
    Assert-PanelLayout ($bufferButtons[1].Enabled) 'a new executor offers the raw low'

    $origBridge = ${function:Invoke-PanelBridge}
    $script:sentIntents = @()
    Set-Item function:script:Invoke-PanelBridge { param($Action, $Channel, $Intent) $script:sentIntents += $Intent; $state.task = @{ kind = $Action } }
    try {
        $limit.Text = '42.00'
        Set-PanelLowBuffer 'none'; Update-PanelView
        $sent = $script:sentIntents[-1] | ConvertFrom-Json
        Assert-PanelLayout ($script:sentIntents.Count -eq 1 -and $sent.action -ceq 'lower-low' -and $sent.buffer -ceq 'none' -and $null -eq $sent.minutes -and $null -eq $sent.threshold -and $null -eq $sent.limit -and $limit.Text -ceq '42.00' -and
            $state.lowBuffer -ceq 'atr' -and $bufferButtons[0].Tag -eq $theme.signal) "the raw-low swap is sent; the setting waits for the merge: $($script:sentIntents[-1])"
        $limit.Clear()
        $state.task = $null
        Add-PanelBoth @{ event = 'merged'; mode = 'live'; symbol = 'SOXS'; id = 'w1'; by = $sent.id; action = 'lower-low'; minutes = 3; buffer = 'none' }
        Add-PanelBoth @{ event = 'result'; id = $sent.id; status = 'merged'; into = 'w1'; action = 'lower-low'; minutes = 3; buffer = 'none' }
        Step-PanelFixture
        Assert-PanelLayout ($state.pending.Count -eq 1 -and $state.lowBuffer -ceq 'none' -and $bufferButtons[1].Tag -eq $theme.signal -and $lowerInfo.Text -ceq 'Reference low 42.24 · sells below it' -and ($receipts.Items -join "`n") -match 'Changed to 3-min low stop \(At the low\)' -and
            @($script:PanelLevels | Where-Object { $_.minutes -eq 3 })[0].price -eq 42.24 -and $activeText.Text -match 'At the low') "after the merge the rule uses the raw low: [$($lowerInfo.Text)] [$($activeText.Text)]"
        Set-PanelLowBuffer 'none'
        Assert-PanelLayout ($script:sentIntents.Count -eq 1) 'clicking the choice already in use sends nothing'

        $state.lowBuffer = 'atr'
        Send-PanelIntent 'lower-low-5'; $sent = $script:sentIntents[-1] | ConvertFrom-Json; $state.task = $null
        Assert-PanelLayout ($sent.minutes -eq 5 -and $sent.buffer -ceq 'none') "a period swap keeps the rule's stop placement: $($script:sentIntents[-1])"
        Add-PanelBoth @{ event = 'result'; id = $sent.id; status = 'rejected'; reason = 'test' }
        Step-PanelFixture
        $state.lowBuffer = 'none'
        Set-PanelLowBuffer 'atr'; $sent = $script:sentIntents[-1] | ConvertFrom-Json; $state.task = $null
        Assert-PanelLayout ($script:sentIntents.Count -eq 3 -and $sent.buffer -ceq 'atr') 'switching back sends the buffer explicitly'
        Add-PanelBoth @{ event = 'merged'; mode = 'live'; symbol = 'SOXS'; id = 'w1'; by = $sent.id; action = 'lower-low'; minutes = 3; buffer = 'atr' }
        Add-PanelBoth @{ event = 'result'; id = $sent.id; status = 'merged'; into = 'w1'; action = 'lower-low'; minutes = 3; buffer = 'atr' }
        Step-PanelFixture
        Assert-PanelLayout ($bufferButtons[0].Tag -eq $theme.signal -and $state.pending.Count -eq 1 -and $state.lowBuffer -ceq 'atr') "back on the ATR buffer: pending $($state.pending.Count)"
    } finally { Set-Item function:script:Invoke-PanelBridge $origBridge; $state.task = $null }
    Set-PanelBothStatus @{}
    Add-PanelBoth @{ event = 'merged'; mode = 'live'; symbol = 'SOXS'; id = 'w1'; by = 'p1'; action = 'lower-low'; threshold = 41.5 }
    Add-PanelBoth @{ event = 'result'; id = 'p1'; status = 'merged'; into = 'w1'; action = 'lower-low'; threshold = 41.5 }
    Add-PanelBoth @{ event = 'reference'; mode = 'live'; id = 'w1'; referenceLow = 42.24 }
    Step-PanelFixture
    Assert-PanelLayout ($state.pending.Count -eq 1 -and $activeText.Text -ceq 'SOXS  Low stop + price stop: sell all below 3-min low 42.24 or 41.50  ·  Watching' -and $priceStop.Enabled -and $priceStop.Text -ceq 'Change stop' -and !$lower.Enabled -and
        ($receipts.Items -join "`n") -match 'Watching both stops: 3-min low \+ below 41\.50') "one rule with both conditions: [$($activeText.Text)] [$($priceStop.Text)]"

    Set-PanelBothStatus @{ chart = $false; swingLow = $null }
    Assert-PanelLayout ($pill.Text -ceq '● Low stop off' -and $activeText.Text -match '3-min low part is not working \(price stop 41\.50 works as usual\)' -and $activeText.Text -notmatch 'this stop is not working') "bars lost on a combined rule: [$($pill.Text)]"
    Set-PanelBothStatus @{ chart = $false; swingLow = $null; chartFix = @{ state = 'manual'; preferred = 'schwab'; hint = 'The source of candles is manually set to "Schwab bars", so the backend does not repair TradingView automatically: pick another source or click "Repair"' } }
    Assert-PanelLayout ($pill.Text -ceq '● Low stop off' -and $activeText.Text.EndsWith('3-min low part is not working (price stop 41.50 works as usual). The source of candles is manually set to "Schwab bars", so the backend does not repair TradingView automatically: pick another source or click "Repair".')) "combined rule: blind line follows the backend repair state: [$($activeText.Text)]"
    Set-PanelBothStatus @{}
    Add-PanelBoth @{ event = 'signal'; mode = 'live'; id = 'w1'; action = 'lower-low'; trigger = 'price'; threshold = 41.5; quantity = 10 }
    Add-PanelBoth @{ event = 'fillVerified'; mode = 'live'; id = 'w1'; quantity = 10 }
    Add-PanelBoth @{ event = 'result'; id = 'w1'; status = 'fill-verified' }
    Step-PanelFixture
    Assert-PanelLayout ($state.pending.Count -eq 0 -and ($receipts.Items -join "`n") -match 'Triggered! Price stop \(below 41\.50\) → ordering 10 shares') 'the log says which stop fired'

    Add-PanelBoth @{ event = 'received'; mode = 'live'; symbol = 'SOXS'; id = 'w2'; action = 'stop-one'; threshold = 41 }
    Step-PanelFixture
    Assert-PanelLayout ($priceStop.Enabled -and $priceStop.Text -ceq 'Change stop' -and $lower.Enabled -and $lower.Text -ceq 'Add 3-min low' -and $lower5.Text -ceq 'Add 5-min low') "a waiting price stop can be moved or get a lower-low on top: [$($priceStop.Text)] [$($lower.Text)] $($lower.Enabled)"

    $dragBars = $state.chart.bars; $dragMinutes = $state.chart.minutes
    $state.chart.live.Clear(); $state.chart.minutes = 1; $state.chart.span = $null
    $tb = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - 60 * 60000
    $state.chart.bars = @(foreach ($i in 0..59) { , @(($tb + $i * 60000), ([Math]::Round(42.25 + 0.75 * [Math]::Sin($i / 7.0), 2))) })
    $script:dragBmp = $null
    function Invoke-PanelChartPaint {
        if ($null -ne $script:dragBmp) { $script:dragBmp.Dispose() }
        $script:dragBmp = [Drawing.Bitmap]::new([Math]::Max(200, $chart.ClientSize.Width), [Math]::Max(120, $chart.ClientSize.Height)); $cg = [Drawing.Graphics]::FromImage($script:dragBmp)
        try { Show-PanelChart $chart $cg } finally { $cg.Dispose() }
    }
    $mouseFlags = [Reflection.BindingFlags]'Instance, NonPublic'
    function Send-PanelChartMouse([string]$Kind, [double]$X, [double]$Y, [string]$Button = 'Left') {
        $args1 = [Windows.Forms.MouseEventArgs]::new([Windows.Forms.MouseButtons]$Button, 1, [int]$X, [int]$Y, 0)
        $null = [Windows.Forms.Control].GetMethod("OnMouse$Kind", $mouseFlags).Invoke($chart, [object[]]@($args1))
    }
    $origBridge = ${function:Invoke-PanelBridge}
    $script:sentIntents = @()
    Set-Item function:script:Invoke-PanelBridge { param($Action, $Channel, $Intent) $script:sentIntents += $Intent; $state.task = @{ kind = $Action } }
    try {
        Invoke-PanelChartPaint
        $hit = $script:PanelStopHit; $scale = $script:PanelChartScale
        Assert-PanelLayout ($null -ne $hit -and $hit.price -eq 41 -and $script:PanelStopLine.armed -and $hit.tag.X -ge $scale.right) "the armed price stop is a draggable line with its price on the axis: $($hit.price) tag $($hit.tag) right $($scale.right)"
        $tagInk = $script:dragBmp.GetPixel($hit.tag.X + 1, $hit.tag.Y + 1)
        Assert-PanelLayout ($tagInk.ToArgb() -eq $theme.red.ToArgb()) "the price-stop tag on the axis is red: $tagInk"
        Assert-PanelLayout (@($script:PanelChartHits | Where-Object { $_.text -match '^Price stop 41\.00' -and $_.rect.X -ge $scale.right }).Count -eq 1) 'the red tag explains itself on hover like the line'
        $midX = ($scale.left + $scale.right) / 2
        $perPx = ($scale.high - $scale.low) / ($scale.bottom - $scale.topY)
        $tagX = $hit.tag.X + $hit.tag.Width / 2

        Send-PanelChartMouse 'Down' $midX $hit.y; Send-PanelChartMouse 'Move' $midX ($hit.y - 30); Send-PanelChartMouse 'Up' $midX ($hit.y - 30)
        Assert-PanelLayout ($script:sentIntents.Count -eq 0 -and $null -eq $script:PanelStopDrag) 'the line itself is not a handle'

        Send-PanelChartMouse 'Down' $tagX $hit.y; Send-PanelChartMouse 'Move' $tagX ($hit.y + 2); Send-PanelChartMouse 'Up' $tagX ($hit.y + 2)
        Assert-PanelLayout ($script:sentIntents.Count -eq 0 -and $null -eq $script:PanelStopDrag) 'a tap on the tag is not a drag'

        Send-PanelChartMouse 'Down' $tagX ($hit.y + 3)
        Send-PanelChartMouse 'Move' $tagX ($hit.y - 27)
        $want = [Math]::Round(41 + 30 * $perPx, 2)
        Assert-PanelLayout ($null -ne $script:PanelStopDrag -and $script:PanelStopDrag.price -eq $want -and $want -lt 42.87) "dragging moves the price: $($script:PanelStopDrag.price) want $want"
        Invoke-PanelChartPaint
        Assert-PanelLayout ($script:PanelStopHit.price -eq $want -and [Math]::Abs($script:PanelStopHit.y - ($hit.y - 30)) -le 1 -and $script:PanelChartScale.low -eq $scale.low -and $script:PanelChartScale.high -eq $scale.high) "the tag follows the drag live and the scale holds still: $($script:PanelStopHit.price) at $($script:PanelStopHit.y)"
        Assert-PanelLayout ($script:dragBmp.GetPixel($script:PanelStopHit.tag.X + 1, $script:PanelStopHit.tag.Y + 1).ToArgb() -eq $theme.red.ToArgb()) 'the live tag is red while dragging'
        Send-PanelChartMouse 'Up' $tagX ($hit.y - 27)
        $sent = $script:sentIntents[-1] | ConvertFrom-Json
        Assert-PanelLayout ($script:sentIntents.Count -eq 1 -and $sent.action -ceq 'stop-one' -and [double]$sent.threshold -eq $want -and $threshold.Text -ceq $want.ToString('0.00', $script:PanelCulture) -and $null -eq $script:PanelStopDrag) "release sends the price-stop command with the dragged price: $($script:sentIntents[-1]) box [$($threshold.Text)]"

        $tab5 = @($script:PanelChartTabs | Where-Object { $_.minutes -eq 5 })[0]
        Send-PanelChartMouse 'Click' ($tab5.rect.X + 3) ($tab5.rect.Y + 3)
        Assert-PanelLayout ($state.chart.minutes -eq 1) 'the click after a drag does not switch the period'

        $state.task = $null; Update-PanelView
        Assert-PanelLayout ($script:PanelStopLine.price -eq $want -and @($script:PanelLevels | Where-Object { $_.stop }).Count -eq 1) "the line stays at the sent price while the command is in flight: $($script:PanelStopLine.price)"
        $state.pending.Remove($sent.id); Update-PanelView
        Assert-PanelLayout ($script:PanelStopLine.price -eq 41) 'a command that went nowhere: the line goes back'

        Invoke-PanelChartPaint; $hit = $script:PanelStopHit
        $tagY = $hit.tag.Y + $hit.tag.Height / 2
        Send-PanelChartMouse 'Down' ($hit.tag.X + $hit.tag.Width / 2) $tagY
        Send-PanelChartMouse 'Move' ($hit.tag.X + $hit.tag.Width / 2) $scale.topY
        Assert-PanelLayout ($script:PanelStopDrag.price -ge 42.87) "the tag is a handle too: $($script:PanelStopDrag.price)"
        Send-PanelChartMouse 'Up' ($hit.tag.X + $hit.tag.Width / 2) $scale.topY
        Invoke-PanelChartPaint
        Assert-PanelLayout ($script:sentIntents.Count -eq 1 -and $null -eq $script:PanelStopDrag -and $script:PanelStopHit.price -eq 41 -and $threshold.Text -ceq $want.ToString('0.00', $script:PanelCulture)) "a stop above the last price snaps back and sends nothing: $($script:sentIntents.Count) $($script:PanelStopHit.price)"

        Send-PanelChartMouse 'Down' ($hit.tag.X + 4) ($tagY - 2)
        Send-PanelChartMouse 'Move' ($hit.tag.X + 4) ($tagY + 18)
        Send-PanelChartMouse 'Up' ($hit.tag.X + 4) ($tagY + 18)
        $sent = $script:sentIntents[-1] | ConvertFrom-Json
        Assert-PanelLayout ($script:sentIntents.Count -eq 2 -and $sent.action -ceq 'stop-one' -and [double]$sent.threshold -eq [Math]::Round(41 - 20 * $perPx, 2)) "dragging the tag sends too: $($script:sentIntents[-1])"
        $state.task = $null; $state.pending.Remove($sent.id); Update-PanelView

        Invoke-PanelChartPaint; $hit = $script:PanelStopHit; $scale = $script:PanelChartScale; $perPx = ($scale.high - $scale.low) / ($scale.bottom - $scale.topY)
        Send-PanelChartMouse 'Down' $tagX $hit.y
        Send-PanelChartMouse 'Move' $tagX ($scale.bottom + 60)
        $far = [Math]::Round(41 - ($scale.bottom + 60 - [int]$hit.y) * $perPx, 2)
        Invoke-PanelChartPaint
        Assert-PanelLayout ($script:PanelStopHit.price -eq $far -and [Math]::Abs($script:PanelStopHit.y - $scale.bottom) -le 1 -and $far -lt $scale.low) "past the bottom edge the tag sticks to the edge and shows the dragged price: $($script:PanelStopHit.price) want $far at $($script:PanelStopHit.y)"
        Send-PanelChartMouse 'Up' $tagX ($scale.bottom + 60)
        $sent = $script:sentIntents[-1] | ConvertFrom-Json
        Assert-PanelLayout ($script:sentIntents.Count -eq 3 -and [double]$sent.threshold -eq $far) "a drag past the edge sends the dragged price: $($script:sentIntents[-1])"
        $state.task = $null; $state.pending.Remove($sent.id)

        $state.task = @{ kind = 'send' }; Update-PanelView; Invoke-PanelChartPaint
        Send-PanelChartMouse 'Down' $tagX $script:PanelStopHit.y
        Assert-PanelLayout ($null -eq $script:PanelStopDrag) 'no drag while the price-stop button is greyed'
        $state.task = $null; Update-PanelView
        if ($PreviewPath) {

            Save-PanelPreview ([IO.Path]::ChangeExtension($PreviewPath, $null).TrimEnd('.') + '-pricestop.png')
            Invoke-PanelChartPaint; $s = $script:PanelChartScale
            $script:PanelStopDrag = @{ y0 = 0; start = 41; price = 41.6; moved = $true; armed = $true; low = $s.low; high = $s.high; topY = $s.topY; bottom = $s.bottom }
            Save-PanelPreview ([IO.Path]::ChangeExtension($PreviewPath, $null).TrimEnd('.') + '-dragging.png')
            $script:PanelStopDrag = $null
        }
    } finally { Set-Item function:script:Invoke-PanelBridge $origBridge; $state.task = $null; $state.chart.bars = $dragBars; $state.chart.minutes = $dragMinutes; $threshold.Clear(); $script:PanelStopDrag = $null }
    Add-PanelBoth @{ event = 'merged'; mode = 'live'; symbol = 'SOXS'; id = 'w2'; by = 'p2'; action = 'stop-one'; threshold = 40.5 }
    Add-PanelBoth @{ event = 'result'; id = 'p2'; status = 'merged'; into = 'w2'; action = 'stop-one'; threshold = 40.5 }
    Step-PanelFixture
    Assert-PanelLayout ($activeText.Text -ceq 'SOXS  Price stop: sell all below 40.50  ·  Watching' -and ($receipts.Items -join "`n") -match 'Stop price changed to 40\.50') "moved price stop: [$($activeText.Text)]"
    Add-PanelBoth @{ event = 'merged'; mode = 'live'; symbol = 'SOXS'; id = 'w2'; by = 'p3'; action = 'lower-low'; threshold = 40.5 }
    Add-PanelBoth @{ event = 'result'; id = 'p3'; status = 'merged'; into = 'w2'; action = 'lower-low'; threshold = 40.5 }
    Step-PanelFixture
    Assert-PanelLayout ($state.pending.Count -eq 1 -and $activeText.Text -ceq 'SOXS  Low stop + price stop: sell all below 40.50 (3-min low still awaiting confirmation)  ·  Watching' -and $priceStop.Text -ceq 'Change stop' -and !$lower.Enabled -and $lower.Text -ceq '3-min low stop') "price stop upgraded in place: [$($activeText.Text)]"

    Clear-PanelBinding
    Complete-PanelConnection $bothId 'both' $bothLog
    Update-PanelView
    Assert-PanelLayout ($state.pending.Count -eq 1 -and $activeText.Text -match 'Low stop \+ price stop: sell all below 40\.50') "reattach keeps the combined rule: [$($activeText.Text)]"
    Add-PanelBoth @{ event = 'result'; status = 'cancelled'; id = 'c2'; cancelled = 'w2' }
    Add-PanelBoth @{ event = 'result'; status = 'superseded'; id = 'w2' }
    Step-PanelFixture
    Assert-PanelLayout ($state.pending.Count -eq 0 -and $priceStop.Text -ceq 'Price stop' -and $lower.Text -ceq '3-min low stop') 'cancel clears both at once'

    $dragBars = $state.chart.bars; $state.chart.live.Clear(); $state.chart.minutes = 1; $state.chart.span = $null
    $tb = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - 60 * 60000
    $state.chart.bars = @(foreach ($i in 0..59) { , @(($tb + $i * 60000), ([Math]::Round(42.6 + 0.2 * [Math]::Sin($i / 7.0), 2))) })
    $script:sentIntents = @()
    Set-Item function:script:Invoke-PanelBridge { param($Action, $Channel, $Intent) $script:sentIntents += $Intent; $state.task = @{ kind = $Action } }
    try {
        Set-PanelBothStatus @{ averagePrice = 42.51 }; Invoke-PanelChartPaint
        $hit = $script:PanelStopHit; $scale = $script:PanelChartScale
        $handle = @($script:PanelLevels | Where-Object { $_.stop })
        Assert-PanelLayout ($handle.Count -eq 1 -and $handle[0].handle -and !$script:PanelStopLine.armed -and $hit.price -eq 42.44 -and $hit.y -le $scale.bottom) "no stop: a faint handle about 1% under the last price, inside the chart: $($hit.price) y $($hit.y) bottom $($scale.bottom) / line $($script:PanelStopLine | ConvertTo-Json -Compress) levels $(@($script:PanelLevels | ForEach-Object { $_ | ConvertTo-Json -Compress -Depth 1 }) -join ';') pos $($state.status.positionQuantity) price $($state.status.price) pts $(@(Get-PanelChartPoints).Count)"
        Assert-PanelLayout (@($script:PanelChartHits | Where-Object { $_.text -match 'Price stop' }).Count -eq 0) 'the handle has no text besides its price'
        Assert-PanelLayout (@($script:PanelChartHits | Where-Object { $_.text -match '^Entry cost' -and $_.rect.X -ge $scale.right }).Count -eq 1) 'the cost tag next to the handle is still written (tags step aside)'
        $midX = ($scale.left + $scale.right) / 2; $perPx = ($scale.high - $scale.low) / ($scale.bottom - $scale.topY)
        $tagX = $hit.tag.X + $hit.tag.Width / 2
        Send-PanelChartMouse 'Down' $tagX $hit.y; Send-PanelChartMouse 'Move' $tagX ($hit.y + 10); Send-PanelChartMouse 'Up' $tagX ($hit.y + 10)
        $sent = $script:sentIntents[-1] | ConvertFrom-Json
        Assert-PanelLayout ($script:sentIntents.Count -eq 1 -and $sent.action -ceq 'stop-one' -and [double]$sent.threshold -eq [Math]::Round(42.44 - 10 * $perPx, 2)) "dragging the handle sets a price stop: $($script:sentIntents[-1])"
        $state.task = $null; $state.pending.Remove($sent.id)

        Set-PanelBothStatus @{ positionQuantity = 0 }; Invoke-PanelChartPaint
        Assert-PanelLayout ($null -eq $script:PanelStopLine -and $null -eq $script:PanelStopHit -and @($script:PanelLevels | Where-Object { $_.stop }).Count -eq 0) 'flat: no price-stop line'
        Send-PanelChartMouse 'Down' $tagX $hit.y
        Assert-PanelLayout ($null -eq $script:PanelStopDrag) 'flat: nothing to drag'
        Set-PanelBothStatus @{}
    } finally { Set-Item function:script:Invoke-PanelBridge $origBridge; $state.task = $null; $state.chart.bars = $dragBars; $threshold.Clear(); if ($null -ne $script:dragBmp) { $script:dragBmp.Dispose(); $script:dragBmp = $null } }
    $identity=$bothId; $statusFile=Join-Path $eventDir 'both.status.json'
    Set-PanelFixtureStatus @{ positionQuantity=20; rule=@{action='trailing-stop'; trailing=@{percent=10;high=$null;level=$null}} }
    Update-PanelView
    Assert-PanelLayout ($trailInfo.Text -ceq 'Waiting for the first candle to close') 'trailing waits for a completed candle'
    Set-PanelFixtureStatus @{ positionQuantity=20; rule=@{action='trailing-stop'; trailing=@{percent=10;high=100;level=90;lastClose=95}} }
    Update-PanelView
    Assert-PanelLayout ($trailInfo.Text -match '100' -and $trailInfo.Text -match '90' -and $trailInfo.Text -match '5') 'trailing high level and distance are shown'
    Assert-PanelNoClip 'trailing state'
    $privacy.Checked=$true; Update-PanelView
    Assert-PanelLayout ($trailInfo.Text -match '100' -and $trailInfo.Text -notmatch '\*') 'trailing prices remain visible in privacy mode'
    $privacy.Checked=$false
    Set-PanelFixtureStatus @{ positionQuantity=20; rule=@{action='trailing-stop'; trailing=@{percent=10;high=100;level=90;lastClose=95;feedError='The stop is not working'}} }
    Update-PanelView
    Assert-PanelLayout ($trailInfo.Text -ceq 'The stop is not working' -and $trailInfo.ForeColor -eq [Drawing.Color]::Red) 'trailing feed failure is red'

    $k63Id = @{ sessionId = 'fixture-k63'; pid = $PID }
    $k63Log = Join-Path $eventDir 'k63.jsonl'
    function Add-PanelK63($Event) { [IO.File]::AppendAllText($k63Log, (($k63Id + $Event) | ConvertTo-Json -Compress) + "`n", $script:PanelUtf8) }
    Add-PanelK63 @{ event = 'ready'; mode = 'live'; symbol = 'SOXS'; liveAuthorized = $true; sessionEnd = $end; lowerLowAvailable = $true; account = '*123'; positionQuantity = 0; working = 0 }
    [IO.File]::AppendAllText($k63Log, "{broken`n", $script:PanelUtf8)
    Add-PanelK63 @{ event = 'bridgeReady' }
    Clear-PanelBinding; $state.launch = $null; $state.blocked.Clear(); $state.channel = 'k63'; $symbol.Text = 'SOXS'
    Complete-PanelConnection $k63Id 'k63' $k63Log
    Update-PanelView
    Assert-PanelLayout ($null -ne $state.binding -and !$state.unknown -and ($receipts.Items -join "`n") -match '1 unreadable line') 'reattach skips an unreadable line and says so'
    [IO.File]::AppendAllText($k63Log, "{broken again`n", $script:PanelUtf8)
    Read-PanelLiveEvents
    Assert-PanelLayout (!$state.unknown -and $null -ne $state.readFailSince) 'first unreadable live read: keep re-reading, no disconnect yet'
    $state.readFailSince = [datetime]::UtcNow.AddSeconds(-31)
    Read-PanelLiveEvents
    Assert-PanelLayout ($state.unknown -and ($receipts.Items -join "`n") -match 'unreadable for 30 seconds in a row') 'after 30 s of unreadable records: treated as disconnected (the panel restarts the backend)'

    $arId = @{ sessionId = 'fixture-ar'; pid = $PID }
    $arLog = Join-Path $eventDir 'ar.jsonl'
    function Add-PanelAr($Event) { [IO.File]::AppendAllText($arLog, (($arId + $Event) | ConvertTo-Json -Compress) + "`n", $script:PanelUtf8) }
    $arReady = @{ event = 'ready'; mode = 'live'; symbol = 'SOXS'; liveAuthorized = $true; sessionEnd = $end; lowerLowAvailable = $true; account = '*123'; positionQuantity = 10; working = 0 }
    Add-PanelAr $arReady
    Add-PanelAr @{ event = 'bridgeReady' }
    Add-PanelAr @{ event = 'received'; mode = 'live'; symbol = 'SOXS'; id = 'ar-stop'; action = 'stop-one'; threshold = 40 }
    Clear-PanelBinding; $state.launch = $null; $state.blocked.Clear(); $state.want = $null; $state.channel = 'ar'; $symbol.Text = 'SOXS'
    Complete-PanelConnection $arId 'ar' $arLog
    Update-PanelView
    Assert-PanelLayout ($state.pending.Contains('ar-stop') -and !$state.unknown) 'auto-restart fixture: a stop is armed'
    $state.lastLaunch = [datetime]::UtcNow.AddMinutes(-5)
    Add-PanelAr @{ event = 'fatal'; message = 'CDP transport unavailable' }
    $state.checkAt = [datetime]::MinValue; Step-PanelFixture
    Step-PanelRecover
    Assert-PanelLayout ($null -eq $state.launch) 'a fatal with the shell still alive: wait a moment for the shell to say it restarts'
    Add-PanelAr @{ event = 'executorRestarting'; code = 1; attempt = 1; delayMs = 30000; reason = 'CDP transport unavailable'; message = 'The executor exited unexpectedly: CDP transport unavailable (exit code 1), 30 s until automatic restart (attempt 1); the restart re-reads the actual position and open orders from the broker, Price stop 40.00 restored from the saved record' }
    Add-PanelAr @{ event = 'result'; id = 'ar-stop'; status = 'disconnected'; synthetic = $true; reason = 'The executor exited unexpectedly (added by the supervisor)' }
    $state.checkAt = [datetime]::MinValue; Step-PanelFixture
    Assert-PanelLayout (!$state.unknown -and $null -ne $state.restarting -and $pill.Text -ceq '● Auto-restarting' -and $problem.Text -match '^The backend is auto-restarting \((29|30) s to go, attempt 1\)' -and !$buy.Enabled -and !$close.Enabled -and !$state.pending.Contains('ar-stop')) "shell restarts the executor: [$($pill.Text)] [$($problem.Text)] unknown=$($state.unknown)"
    Assert-PanelLayout (([IO.File]::ReadAllText($state.statusPath) | ConvertFrom-Json).status -ceq 'restarting') 'agents see restarting'
    $state.unknownAt = [datetime]::UtcNow.AddMinutes(-5)
    Step-PanelRecover
    Assert-PanelLayout ($null -eq $state.launch -and $null -ne $state.binding) 'no full restart while the shell restarts the executor'
    Assert-PanelNoClip 'auto restart'
    $state.restarting.until = [datetime]::UtcNow.AddSeconds(-1); Update-PanelView
    Assert-PanelLayout ($problem.Text -match '^The backend is auto-restarting \(attempt 1, starting' ) "after the delay: starting: [$($problem.Text)]"
    Add-PanelAr @{ event = 'result'; id = 'late-cmd'; status = 'rejected'; reason = 'executor restarting' }
    Step-PanelFixture
    Assert-PanelLayout (($receipts.Items -join "`n") -match 'Not executed: The backend is auto-restarting') 'a command sent during the gap is explained'

    Add-PanelAr ($arReady + @{ autoRestart = $true })
    Add-PanelAr @{ event = 'received'; mode = 'live'; symbol = 'SOXS'; id = 'ar-stop2'; action = 'stop-one'; threshold = 40 }
    $state.checkAt = [datetime]::MinValue; Step-PanelFixture
    Assert-PanelLayout ($null -ne $state.binding -and $null -eq $state.restarting -and !$state.unknown -and $null -eq $state.launch -and $state.pending.Contains('ar-stop2') -and !$state.pending.Contains('late-cmd') -and $activeText.Text -match 'Price stop: sell all below 40\.00') "reattached after the automatic restart: [$($pill.Text)] [$($activeText.Text)]"
    Assert-PanelLayout (($receipts.Items -join "`n") -match 'has auto-restarted') 'the log says the backend is back'

    Add-PanelAr @{ event = 'fatal'; message = 'CDP transport unavailable' }
    Add-PanelAr @{ event = 'executorRestarting'; code = 1; attempt = 1; delayMs = 30000; message = 'The executor exited unexpectedly, 30 s until automatic restart (attempt 1)' }
    $state.checkAt = [datetime]::MinValue; Step-PanelFixture
    Assert-PanelLayout ($null -ne $state.restarting) 'restarting again'
    $dead = 1; while (Get-Process -Id $dead -ErrorAction SilentlyContinue) { $dead += 7 }
    $state.binding.pid = $dead
    $state.checkAt = [datetime]::MinValue; Step-PanelFixture
    Assert-PanelLayout ($state.unknown -and $null -eq $state.restarting -and $pill.Text -ceq '● Disconnected') "the shell itself is gone: disconnected: [$($pill.Text)]"
    $state.lastLaunch = [datetime]::UtcNow.AddMinutes(-5); $state.unknownAt = [datetime]::MinValue
    Step-PanelRecover
    Assert-PanelLayout ($null -ne $state.launch -and $state.launch.phase -ceq 'spawn') 'then the panel relaunches (with its own backoff if that fails)'
    $state.launch = $null

    $sbId = @{ sessionId = 'fixture-sb'; pid = $PID }
    $sbLog = Join-Path $eventDir 'sb.jsonl'
    $identity = $sbId; $statusFile = Join-Path $eventDir 'sb.status.json'
    [IO.File]::AppendAllText($sbLog, (($sbId + $arReady) | ConvertTo-Json -Compress) + "`n" + (($sbId + @{ event = 'bridgeReady' }) | ConvertTo-Json -Compress) + "`n" + (($sbId + @{ event = 'received'; mode = 'live'; symbol = 'SOXS'; id = 'sb-low'; action = 'lower-low'; threshold = 40 }) | ConvertTo-Json -Compress) + "`n", $script:PanelUtf8)
    Clear-PanelBinding; $state.launch = $null; $state.blocked.Clear(); $state.channel = 'sb'; $symbol.Text = 'SOXS'
    Complete-PanelConnection $sbId 'sb' $sbLog
    Set-PanelFixtureStatus @{ rule = @{ id = 'sb-low'; action = 'lower-low'; threshold = 40; waitingBars = $true } }
    Assert-PanelLayout ($activeText.Text -match 'Low stop is waiting for candles; the price stop works as usual' -and $activeText.ForeColor -eq $theme.amber) "waitingBars: [$($activeText.Text)]"
    Set-PanelFixtureStatus @{ positionQuantity = 0; rule = @{ id = 'sb-low'; action = 'lower-low'; threshold = 40; flatStandby = $true; standby = 'Flat standby: there is no position now; the stop becomes active automatically when a position appears' } }
    Assert-PanelLayout ($activeText.Text -match 'Flat standby' -and $activeText.ForeColor -eq $theme.muted -and $pill.Text -ceq '● Ready') "flat standby is grey, not a fault: [$($pill.Text)] [$($activeText.Text)]"
    Assert-PanelNoClip 'flat standby'
    Set-PanelFixtureStatus @{ positionQuantity = 20; positionStatus = 'api-held'; rule = $null }
    Assert-PanelLayout ($positionLabel.Text -ceq 'Position 20 shares (per API)' -and $close.Text -ceq 'Sell all 20 shares') "api-held position: [$($positionLabel.Text)]"
    Assert-PanelNoClip 'api-held position'

    Set-PanelText $null 'x'; Set-PanelText 'not a control' 'x'
    $switchText = $null
    $switch.Text = ''
    & { switch ('x') { 'x' { Update-PanelView } } }
    $switchText = $switch.Text
    Assert-PanelLayout ([bool]$switchText) "Update-PanelView inside a switch statement still updates the switch button: [$switchText]"
    $keepLog = $script:PanelErrorLog; $script:PanelErrorLog = Join-Path $eventDir 'panel-errors.log'
    Write-PanelError ([InvalidOperationException]::new('test exception')) 'test'
    Assert-PanelLayout ([IO.File]::ReadAllText($script:PanelErrorLog) -match 'test System\.InvalidOperationException: test exception') 'unhandled exceptions go to panel-errors.log'
    $script:PanelErrorLog = $keepLog
    [IO.File]::AppendAllText($sbLog, (($sbId + @{ event = 'result'; id = 'pc1'; status = 'pending-confirmation'; reason = 'The original command result is pending verification; check the related orders and position at the broker. It is not resent automatically until confirmed.'; originalId = 'old1' }) | ConvertTo-Json -Compress) + "`n", $script:PanelUtf8)
    Step-PanelFixture
    Assert-PanelLayout ([string]$receipts.Items[0] -match 'Not executed: The original command result is pending verification') "pending-confirmation: one line in the log, no dialog: [$($receipts.Items[0])]"

    $script:PanelPinned = @('ZZL', 'ZZS')
    $origBridge = ${function:Invoke-PanelBridge}; $origSpawn = ${function:Start-PanelExecutorProcess}; $origUp = ${function:Test-PanelStackUp}; $origStale = ${function:Clear-PanelStaleExecutor}
    $script:bridgeCalls = @(); $script:spawned = @(); $script:upChannels = @('zzl', 'zzs')
    Set-Item function:script:Invoke-PanelBridge { param($Action, $Channel, $Intent) $script:bridgeCalls += "$Action $Channel $Intent" }
    Set-Item function:script:Start-PanelExecutorProcess { param($Sym, $Pipe) $script:spawned += "$Sym $Pipe"; $null }
    Set-Item function:script:Test-PanelStackUp { param($Channel) $script:upChannels -ccontains $Channel }
    Set-Item function:script:Clear-PanelStaleExecutor { param($Pipe) $false }
    try {
        $dual = @{}
        foreach ($sym in 'ZZL', 'ZZS') {
            $ch = $sym.ToLowerInvariant()
            $dual[$sym] = @{ id = @{ sessionId = "fixture-$ch"; pid = $PID }; log = (Join-Path $eventDir "$ch.jsonl"); status = (Join-Path $eventDir "$ch.status.json") }
            [IO.File]::WriteAllText($dual[$sym].log, (($dual[$sym].id + @{ event = 'ready'; mode = 'live'; symbol = $sym; liveAuthorized = $true; sessionEnd = $end; lowerLowAvailable = $true; account = '*123'; positionQuantity = 30; working = 0; fastSwitch = $true }) | ConvertTo-Json -Compress) + "`n" +
                (($dual[$sym].id + @{ event = 'bridgeReady' }) | ConvertTo-Json -Compress) + "`n", $script:PanelUtf8)
        }
        $setDual = { param($Sym, $Fields)
            $base = @{ symbol = $Sym; at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); page = 'ok'; positionQuantity = 0; working = 0; price = 40.1; tradeTime = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); chart = $true; rule = $null; sessionEnd = $end }
            foreach ($key in $Fields.Keys) { $base[$key] = $Fields[$key] }
            [IO.File]::WriteAllText($dual[$Sym].status, (($dual[$Sym].id + $base) | ConvertTo-Json -Compress -Depth 8), $script:PanelUtf8)
            $state.othersAt = [datetime]::MinValue; $state.checkAt = [datetime]::MinValue
        }
        Clear-PanelBinding; $state.launch = $null; $state.want = $null; $state.blocked.Clear(); $state.channel = 'zzl'; $state.other = ''; $state.lastSymbol = ''; $symbol.Text = 'ZZL'
        Complete-PanelConnection $dual['ZZL'].id 'zzl' $dual['ZZL'].log

        [IO.File]::AppendAllText($dual['ZZL'].log, (($dual['ZZL'].id + @{ event = 'received'; mode = 'live'; symbol = 'ZZL'; id = 'zzl-stop'; action = 'stop-one'; threshold = 41.5 }) | ConvertTo-Json -Compress) + "`n", $script:PanelUtf8)
        & $setDual 'ZZL' @{ positionQuantity = 30; rule = @{ id = 'zzl-stop'; action = 'stop-one'; threshold = 41.5 } }
        & $setDual 'ZZS' @{}
        Read-PanelLiveEvents; Step-PanelOthers; Update-PanelView
        Assert-PanelLayout ($state.binding.symbol -ceq 'ZZL' -and $state.endpoint -ceq 'zzl' -and !(Test-PanelShown $otherLine) -and $switch.Text -ceq 'ZZS' -and $switch.Enabled) "on ZZL; ZZS flat and idle: no other line [$($otherLine.Text)] [$($switch.Text)]"
        & $setDual 'ZZS' @{ positionQuantity = 18; rule = @{ id = 'zzs-low'; action = 'lower-low'; minutes = 3; reference = 54.46 } }
        Step-PanelOthers; Update-PanelView
        Assert-PanelLayout ((Test-PanelShown $otherLine) -and $otherLine.Text -ceq 'ZZS 18 shares · 3-min low 54.46' -and $otherLine.ForeColor -eq $theme.muted) "the other pinned symbol in one line: [$($otherLine.Text)]"
        Assert-PanelNoClip 'other pinned symbol line'
        $need = Assert-PanelFits 'other pinned symbol line'
        $privacy.Checked = $true; Update-PanelView
        Assert-PanelLayout ($otherLine.Text -ceq 'ZZS * shares · 3-min low 54.46') "privacy: [$($otherLine.Text)]"
        $privacy.Checked = $false; Update-PanelView

        [IO.File]::WriteAllText($script:PanelLastQtyPath, '{"symbols":{"ZZS":18,"ZZL":30}}')
        $script:PanelQtyEditedAt = [datetime]::MinValue
        $restartsBefore = $script:spawned.Count
        Invoke-PanelSwitch
        Update-PanelView
        Assert-PanelLayout ($quantity.Text -ceq '18') "the last ZZS buy quantity is filled in: [$($quantity.Text)]"
        Assert-PanelLayout ($state.channel -ceq 'zzs' -and $null -eq $state.launch -and $null -eq $state.binding -and $symbol.Text -ceq 'ZZS' -and @($script:bridgeCalls).Count -eq 1 -and $script:bridgeCalls[0] -ceq 'status zzs ' -and
            $script:spawned.Count -eq $restartsBefore) "clicking ZZS only rebinds the view: [$($state.channel)] [$($script:bridgeCalls -join ' | ')] launch=$($null -ne $state.launch)"
        Complete-PanelConnection $dual['ZZS'].id 'zzs' $dual['ZZS'].log
        $state.checkAt = [datetime]::MinValue; Read-PanelLiveEvents; Step-PanelOthers; Update-PanelView
        Assert-PanelLayout ($state.binding.symbol -ceq 'ZZS' -and $pill.Text -ceq '● Ready' -and $positionLabel.Text -ceq 'Position 18 shares' -and $switch.Text -ceq 'ZZL' -and $otherLine.Text -ceq 'ZZL 30 shares · Price stop 41.50') "now on ZZS, ZZL shown in one line: [$($pill.Text)] [$($positionLabel.Text)] [$($otherLine.Text)]"
        Assert-PanelLayout (($receipts.Items -join "`n") -notmatch '41\.50') "the log shows only the viewed channel: $($receipts.Items -join ' | ')"

        Start-PanelLaunch 'probe'
        Assert-PanelLayout ($state.launch.channel -ceq 'zzs' -and $state.launch.symbol -ceq 'ZZS' -and $state.launch.phase -ceq 'probe') "restart acts on the viewed channel: $($state.launch.channel)"
        $state.launch = $null
        Complete-PanelConnection $dual['ZZS'].id 'zzs' $dual['ZZS'].log

        $state.task = @{ kind = 'send' }; $script:bridgeCalls = @()
        Invoke-PanelSwitchTo 'ZZL'
        Assert-PanelLayout ($state.channel -ceq 'zzs' -and $state.viewNext -ceq 'ZZL' -and $script:bridgeCalls.Count -eq 0) 'waits for the step in flight'
        $quantity.Text = '7'
        $state.task = $null; Step-PanelView
        Assert-PanelLayout ($state.channel -ceq 'zzl' -and $null -eq $state.viewNext -and $script:bridgeCalls[0] -ceq 'status zzl ') "then switches the view: [$($script:bridgeCalls -join ' | ')]"
        Assert-PanelLayout ($quantity.Text -ceq '30') "switching fills that symbol's last quantity: [$($quantity.Text)]"

        $script:bridgeCalls = @(); $symbol.Text = 'NVDA'
        Start-PanelLaunch 'probe'
        Assert-PanelLayout ($state.channel -ceq 'trade' -and $state.viewWant -ceq 'NVDA' -and $script:bridgeCalls[0] -ceq 'status trade ') "another symbol goes to the trade channel: [$($script:bridgeCalls -join ' | ')]"

        $script:upChannels = @(); $script:spawned = @(); $state.pinnedAt = @{}; $state.pinnedNext = [datetime]::MinValue
        Step-PanelPinned
        Assert-PanelLayout (($script:spawned -join ',') -ceq 'ZZL zzl,ZZS zzs') "both pinned stacks started when missing: $($script:spawned -join ',')"
        $state.pinnedNext = [datetime]::MinValue; Step-PanelPinned
        Assert-PanelLayout ($script:spawned.Count -eq 2) 'not again within 2 minutes'
        $state.channel = 'zzs'; $state.pinnedAt = @{}; $state.pinnedNext = [datetime]::MinValue; $script:spawned = @(); $script:upChannels = @('zzl')
        Step-PanelPinned
        Assert-PanelLayout ($script:spawned.Count -eq 0) 'the viewed channel is left to the normal launch; a running one is left alone'
        $script:upChannels = @(); Step-PanelPinned
        Assert-PanelLayout ($script:spawned.Count -eq 0) 'checks at most every 30 seconds'
    } finally {
        Set-Item function:script:Invoke-PanelBridge $origBridge; Set-Item function:script:Start-PanelExecutorProcess $origSpawn; Set-Item function:script:Test-PanelStackUp $origUp; Set-Item function:script:Clear-PanelStaleExecutor $origStale
        $state.task = $null; $state.viewWant = $null; $state.viewNext = $null; $script:PanelPinned = @()
        Remove-Item -LiteralPath $script:PanelLastQtyPath -ErrorAction SilentlyContinue
    }
    Clear-PanelBinding
    'PASS: ready/blocked states, live price and position, rule lifecycle, chained stop, cancel, reattach, ticker switch (in place, with fallback), launch states, both stops in one rule'
} finally { [IO.Directory]::Delete($eventDir, $true) }
