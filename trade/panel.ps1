param([switch]$CheckLayout, [string]$PreviewPath, [string]$SnapshotPath)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'panel-core.ps1')
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()

try { [Windows.Forms.Application]::SetUnhandledExceptionMode([Windows.Forms.UnhandledExceptionMode]::CatchException) } catch { }

$root = Split-Path $PSScriptRoot -Parent
$settingsPath = Join-Path $root 'output/price_alert/panel/settings.json'
$bridgePath = Join-Path $PSScriptRoot 'resident-input.ps1'
$eventDir = Join-Path $root 'output/price_alert/resident-events'
$state = @{ channel = 'trade'; binding = $null; task = $null; offset = 0L; endpoint = ''; log = ''; pending = [ordered]@{}; blocked = @{}
    unknown = $false; checkAt = [datetime]::MinValue; launch = $null; launchNote = ''; status = $null; statusAt = [datetime]::MinValue
    lastLaunch = [datetime]::MinValue; statusPath = $null; lastStatus = ''; statusWarning = $false
    repair = $null; repairAuto = [datetime]::MinValue; blind = $false; blindSince = $null; other = ''; lastSymbol = ''; lowBuffer = 'atr'

    blockedBy = @{}; want = $null; readFailSince = $null

    restarting = $null; unknownAt = [datetime]::MinValue

    viewWant = $null; viewNext = $null; qtyFor = ''; pinnedAt = @{}; pinnedNext = [datetime]::MinValue; others = @(); othersAt = [datetime]::MinValue }
$script:PanelDmSent = @()
$state.worker = [Management.Automation.Runspaces.RunspaceFactory]::CreateRunspace()
$state.worker.Open()
$watcherActions = 'stop-one', 'trailing-stop', 'lower-low', 'breakout-one'

function New-PanelColor([string]$Hex) { [Drawing.ColorTranslator]::FromHtml($Hex) }
$theme = @{
    bg = New-PanelColor '#0E0F10'; card = New-PanelColor '#17191B'; edge = New-PanelColor '#2A2D30'; input = New-PanelColor '#0E0F10'; line = New-PanelColor '#3A3E42'
    text = New-PanelColor '#EDEDE8'; muted = New-PanelColor '#8B8F93'; dim = New-PanelColor '#5A5E62'; title = New-PanelColor '#C9CBC6'
    green = New-PanelColor '#3DBE7A'; red = New-PanelColor '#E0463A'; amber = New-PanelColor '#E5A23B'; signal = New-PanelColor '#F26B1D'
    ghost = New-PanelColor '#1E2124'; off = New-PanelColor '#141618'; ink = New-PanelColor '#0E0F10'

    low3 = New-PanelColor '#4C9BFF'; low5 = New-PanelColor '#B07CFF'
}
$fontName = 'Microsoft YaHei UI'

$families = @([Drawing.FontFamily]::Families | ForEach-Object Name)
$numberFont = if ($families -ccontains 'Bahnschrift Condensed') { 'Bahnschrift Condensed' } elseif ($families -ccontains 'Bahnschrift') { 'Bahnschrift' } else { $fontName }
$numberBold = if ($families -ccontains 'Bahnschrift SemiBold Condensed') { 'Bahnschrift SemiBold Condensed' } else { $numberFont }

$script:PanelZoom = 0.7
function Get-PanelPx([double]$Value) { [int][Math]::Round($Value * $script:PanelZoom) }
function New-PanelFont([single]$Size, [switch]$Bold, [string]$Family = $fontName) {
    [Drawing.Font]::new($Family, [single][Math]::Max(9, $Size * $script:PanelZoom), $(if ($Bold) { [Drawing.FontStyle]::Bold } else { [Drawing.FontStyle]::Regular }))
}

function Get-PanelBlend($From, $To, [double]$T) {
    [Drawing.Color]::FromArgb([int]($From.R + ($To.R - $From.R) * $T), [int]($From.G + ($To.G - $From.G) * $T), [int]($From.B + ($To.B - $From.B) * $T))
}
function New-PanelRoundPath([single]$X, [single]$Y, [single]$Width, [single]$Height, [single]$Radius) {
    $path = New-Object Drawing.Drawing2D.GraphicsPath

    if ($Width -lt 2 -or $Height -lt 2) { return $path }
    if ($Radius -le 0) { $path.AddRectangle([Drawing.RectangleF]::new($X, $Y, $Width, $Height)); return $path }
    $d = [Math]::Min($Radius * 2, [Math]::Min($Width, $Height))
    $path.AddArc($X, $Y, $d, $d, 180, 90); $path.AddArc($X + $Width - $d, $Y, $d, $d, 270, 90)
    $path.AddArc($X + $Width - $d, $Y + $Height - $d, $d, $d, 0, 90); $path.AddArc($X, $Y + $Height - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    $path
}
function Set-PanelRounded($Graphics, $Path, $Fill, $Border) {
    $Graphics.SmoothingMode = [Drawing.Drawing2D.SmoothingMode]::AntiAlias
    if ($null -ne $Fill) { $brush = [Drawing.SolidBrush]::new($Fill); try { $Graphics.FillPath($brush, $Path) } finally { $brush.Dispose() } }
    if ($null -ne $Border) { $pen = [Drawing.Pen]::new($Border); try { $Graphics.DrawPath($pen, $Path) } finally { $pen.Dispose() } }
}
function Set-PanelLine($Graphics, $Color, [single]$X1, [single]$Y1, [single]$X2, [single]$Y2, [single]$Width = 1) {
    $pen = [Drawing.Pen]::new($Color, $Width); try { $Graphics.DrawLine($pen, $X1, $Y1, $X2, $Y2) } finally { $pen.Dispose() }
}

$script:PanelSetStyle = [Windows.Forms.Control].GetMethod('SetStyle', [Reflection.BindingFlags]'Instance, NonPublic')
function Set-PanelSmooth($Control) { $null = $script:PanelSetStyle.Invoke($Control, [object[]]@([Windows.Forms.ControlStyles]'OptimizedDoubleBuffer, AllPaintingInWmPaint, ResizeRedraw', $true)) }

$script:PanelGetState = [Windows.Forms.Control].GetMethod('GetState', [Reflection.BindingFlags]'Instance, NonPublic', $null, [type[]]@([int]), $null)
function Test-PanelShown($Control) { if ($script:PanelGetState) { [bool]$script:PanelGetState.Invoke($Control, [object[]]@(2)) } else { $Control.Visible } }

try {
    Add-Type -Namespace TradingSys -Name Native -MemberDefinition @'
[DllImport("dwmapi.dll")] public static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);
[DllImport("uxtheme.dll", CharSet = CharSet.Unicode)] public static extern int SetWindowTheme(IntPtr hwnd, string app, string idList);
'@ -ErrorAction Stop
} catch { }
function Set-PanelDarkChrome($Window) {
    try {
        $on = 1; [void][TradingSys.Native]::DwmSetWindowAttribute($Window.Handle, 20, [ref]$on, 4)
        $caption = $theme.card.R -bor ($theme.card.G -shl 8) -bor ($theme.card.B -shl 16)
        [void][TradingSys.Native]::DwmSetWindowAttribute($Window.Handle, 35, [ref]$caption, 4)
        $edge = $theme.edge.R -bor ($theme.edge.G -shl 8) -bor ($theme.edge.B -shl 16)
        [void][TradingSys.Native]::DwmSetWindowAttribute($Window.Handle, 34, [ref]$edge, 4)
    } catch { }
}
function Set-PanelDarkScroll($Control) { try { [void][TradingSys.Native]::SetWindowTheme($Control.Handle, 'DarkMode_Explorer', $null) } catch { } }

function New-PanelIcon {
    $bitmap = [Drawing.Bitmap]::new(32, 32)
    $g = [Drawing.Graphics]::FromImage($bitmap)
    try {
        $g.SmoothingMode = [Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $back = New-PanelRoundPath 0 0 31 31 5
        Set-PanelRounded $g $back $theme.card $theme.edge
        $pen = [Drawing.Pen]::new($theme.text, 2.6); $pen.LineJoin = 'Miter'
        $g.DrawLines($pen, [Drawing.PointF[]]@([Drawing.PointF]::new(6, 20), [Drawing.PointF]::new(12, 13), [Drawing.PointF]::new(17, 17), [Drawing.PointF]::new(25, 8)))
        $pen.Dispose()
        $brush = [Drawing.SolidBrush]::new($theme.signal); $g.FillRectangle($brush, 6, 24, 20, 3); $brush.Dispose()
        [Drawing.Icon]::FromHandle($bitmap.GetHicon())
    } finally { $g.Dispose() }
}

$form = New-Object Windows.Forms.Form
$form.Text = 'Trading Panel'
$form.StartPosition = 'CenterScreen'
$form.AutoScaleMode = 'Dpi'
$form.ClientSize = [Drawing.Size]::new(1280, 800)
$form.MinimumSize = [Drawing.Size]::new(1120, 640)
$form.Font = New-PanelFont 10
$form.ForeColor = $theme.text
$form.BackColor = $theme.bg
try { $form.Icon = New-PanelIcon } catch { }
$form.Add_HandleCreated({ Set-PanelDarkChrome $this })

function New-PanelGrid([int]$Columns = 1) {
    $grid = New-Object Windows.Forms.TableLayoutPanel
    $grid.ColumnCount = $Columns
    $grid.Margin = [Windows.Forms.Padding]::new(0)
    $grid.Padding = [Windows.Forms.Padding]::new(0)
    $grid
}
function Add-PanelCell($Grid, $Control) {
    $Grid.Controls.Add($Control, 0, $Grid.RowCount)
    $Grid.RowCount++
    [void]$Grid.RowStyles.Add([Windows.Forms.RowStyle]::new('AutoSize'))
    if ($script:PanelCards.Contains($Grid) -and $Control -isnot [Windows.Forms.Button] -and $Control -isnot [Windows.Forms.TextBox]) { $Control.BackColor = $theme.card }
}
$shell = New-PanelGrid
$shell.Dock = 'Fill'
$shell.BackColor = $theme.bg
[void]$shell.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Percent', 100))
$form.Controls.Add($shell)

$script:PanelCards = New-Object Collections.Generic.HashSet[object]
function Add-PanelCard($Column) {
    $grid = New-PanelGrid
    $grid.AutoSize = $true
    $grid.AutoSizeMode = 'GrowAndShrink'
    $grid.Dock = 'Fill'
    [void]$grid.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Percent', 100))
    $grid.BackColor = $theme.bg
    $grid.Padding = [Windows.Forms.Padding]::new(20, 14, 20, 16)
    $grid.Margin = [Windows.Forms.Padding]::new(0, 0, 0, 12)
    Set-PanelSmooth $grid
    $grid.Add_Paint({ param($sender, $paint)
        $path = New-PanelRoundPath 0.5 0.5 ($sender.Width - 1.5) ($sender.Height - 1.5) 3
        try { Set-PanelRounded $paint.Graphics $path $theme.card $theme.edge } finally { $path.Dispose() }
    })
    [void]$script:PanelCards.Add($grid)
    Add-PanelCell $Column $grid
    $grid
}

function Add-PanelRow($Grid, [int]$Top = 6) {
    $row = New-Object Windows.Forms.FlowLayoutPanel
    $row.AutoSize = $true
    $row.AutoSizeMode = 'GrowAndShrink'
    $row.WrapContents = $false
    $row.Anchor = 'Left, Top'
    $row.Margin = [Windows.Forms.Padding]::new(0, $Top, 0, 0)
    Set-PanelSmooth $row
    $row.Add_Paint({ param($sender, $paint)
        foreach ($child in $sender.Controls) {
            if ($child -isnot [Windows.Forms.TextBox] -or !(Test-PanelShown $child)) { continue }
            $big = $child -eq $script:PanelSymbolBox
            $padX = Get-PanelPx $(if ($big) { 12 } else { 9 }); $padY = Get-PanelPx $(if ($big) { 8 } else { 7 })
            $path = New-PanelRoundPath ($child.Left - $padX + 0.5) ($child.Top - $padY + 0.5) ($child.Width + 2 * $padX - 1) ($child.Height + 2 * $padY - 1) 3
            $border = if ($child.Focused) { $theme.signal } elseif ($child.Enabled) { $theme.edge } else { $theme.off }
            try { Set-PanelRounded $paint.Graphics $path $theme.input $border } finally { $path.Dispose() }
            if ($big) {
                $brush = [Drawing.SolidBrush]::new($theme.signal)
                try { $paint.Graphics.FillRectangle($brush, $child.Left - $padX, $child.Bottom + $padY - 3, $child.Width + 2 * $padX, 3) } finally { $brush.Dispose() }
            }
        }
    })
    Add-PanelCell $Grid $row
    $row
}
function New-PanelLabel([string]$Text, [single]$Size = 10, [switch]$Bold, $Color = $theme.muted, [string]$Family = $fontName) {
    $label = New-Object Windows.Forms.Label
    $label.Text = $Text
    $label.AutoSize = $true
    $label.ForeColor = $Color
    $label.Font = New-PanelFont $Size -Bold:$Bold -Family $Family
    $label.Margin = [Windows.Forms.Padding]::new(0, 10, 10, 4)
    $label
}
function Set-PanelChip($Label) { }

function Add-PanelTitle($Grid, [string]$Index, [string]$Text, [string]$Hint = '') {
    $row = Add-PanelRow $Grid 0
    if ($Index) {
        $number = New-PanelLabel $Index 12 -Color $theme.signal -Family $numberBold
        $number.Margin = [Windows.Forms.Padding]::new(0, 6, 6, 0)
        $row.Controls.Add($number)
    }
    $head = New-PanelLabel $Text 15 -Bold -Color $theme.text
    $head.Margin = [Windows.Forms.Padding]::new(0, 0, 12, 4)
    $row.Controls.Add($head)
    if ($Hint) { $note = New-PanelLabel $Hint 9; $note.Margin = [Windows.Forms.Padding]::new(0, 7, 0, 0); $row.Controls.Add($note) }
    $row
}
function New-PanelInput([string]$Name, [int]$Width, [string]$Value = '', [single]$Size = 13) {
    $box = New-Object Windows.Forms.TextBox
    $box.AccessibleName = $Name
    $box.Width = $Width
    $box.Text = $Value
    $box.Font = New-PanelFont $Size -Family $numberBold
    $box.BackColor = $theme.input
    $box.ForeColor = $theme.text
    $box.BorderStyle = 'None'
    $box.TextAlign = 'Right'
    $box.Margin = [Windows.Forms.Padding]::new(10, 10, 20, 8)
    foreach ($event in 'Add_GotFocus', 'Add_LostFocus', 'Add_VisibleChanged', 'Add_EnabledChanged') { $box.$event({ if ($this.Parent) { $this.Parent.Invalidate() } }) }
    $box
}

$script:PanelKind = @{}
$script:PanelHot = $null
$script:PanelPressed = $null
function New-PanelButton([string]$Text, [string]$Kind, [scriptblock]$Click, [int]$Width = 0, [int]$Height = 34) {
    $button = New-Object Windows.Forms.Button
    $button.Text = $Text
    $button.AccessibleName = $Text
    $button.AutoSize = $Width -eq 0
    $button.MinimumSize = [Drawing.Size]::new($Width, $Height)
    if ($Width) { $button.Size = [Drawing.Size]::new($Width, $Height) }
    $button.Padding = [Windows.Forms.Padding]::new(14, 0, 14, 0)
    $button.Margin = [Windows.Forms.Padding]::new(0, 4, 8, 4)
    $button.FlatStyle = 'Flat'
    $button.FlatAppearance.BorderSize = 0
    $button.Cursor = [Windows.Forms.Cursors]::Hand
    $button.Font = New-PanelFont 10 -Bold
    $script:PanelKind[$button] = $Kind
    $button.Tag = switch -CaseSensitive ($Kind) { 'buy' { $theme.green } 'sell' { $theme.red } default { $theme.ghost } }
    $button.BackColor = $button.Tag
    $button.ForeColor = $theme.text
    Set-PanelSmooth $button
    $button.Add_EnabledChanged({ $this.BackColor = if ($this.Enabled) { $this.Tag } else { $theme.off } })
    $button.Add_MouseEnter({ $script:PanelHot = $this; $this.Invalidate() })
    $button.Add_MouseLeave({ if ($script:PanelHot -eq $this) { $script:PanelHot = $null }; $this.Invalidate() })
    $button.Add_MouseDown({ $script:PanelPressed = $this; $this.Invalidate() })
    $button.Add_MouseUp({ $script:PanelPressed = $null; $this.Invalidate() })
    $button.Add_Paint({ param($sender, $paint)
        $g = $paint.Graphics
        $g.Clear($(if ($sender.Parent) { $sender.Parent.BackColor } else { $theme.card }))
        $kind = $script:PanelKind[$sender]
        $hot = $script:PanelHot -eq $sender; $down = $script:PanelPressed -eq $sender; $on = $sender.Enabled
        $base = $sender.Tag
        switch -CaseSensitive ($kind) {
            { $_ -in 'buy', 'sell' } {
                $fill = if (!$on) { $theme.off } elseif ($down) { Get-PanelBlend $base $theme.ink 0.18 } elseif ($hot) { Get-PanelBlend $base ([Drawing.Color]::White) 0.08 } else { $base }
                $edge = if ($on) { $null } else { $theme.edge }
                $ink = if (!$on) { $theme.dim } elseif ($kind -ceq 'buy') { $theme.ink } else { [Drawing.Color]::White }
            }
            'segment' {

                $lit = $base -eq $theme.signal
                $fill = if ($lit -or $down) { $theme.edge } elseif ($hot) { $theme.ghost } else { $theme.input }
                $brush = [Drawing.SolidBrush]::new($fill); try { $g.FillRectangle($brush, 0, 0, $sender.Width, $sender.Height) } finally { $brush.Dispose() }
                $index = [array]::IndexOf($stopButtons, $sender)
                if ($index -lt 0 -and $null -ne $bufferButtons) { $index = [array]::IndexOf($bufferButtons, $sender) }
                if ($index -lt 0 -and $null -ne $sourceButtons) { $index = [array]::IndexOf($sourceButtons, $sender) }
                if ($index -lt 0 -and $null -ne $routeButtons) { $index = [array]::IndexOf($routeButtons, $sender) }
                Set-PanelLine $g $theme.line 0 0.5 $sender.Width 0.5
                Set-PanelLine $g $theme.line 0 ($sender.Height - 0.5) $sender.Width ($sender.Height - 0.5)
                if ($index -le 0) { Set-PanelLine $g $theme.line 0.5 0 0.5 $sender.Height }
                Set-PanelLine $g $theme.line ($sender.Width - 0.5) 0 ($sender.Width - 0.5) $sender.Height
                if ($lit) { $bar = [Drawing.SolidBrush]::new($theme.signal); try { $g.FillRectangle($bar, 1, $sender.Height - 3, $sender.Width - 2, 2) } finally { $bar.Dispose() } }
                $ink = if ($lit) { $theme.text } elseif ($on) { $theme.muted } else { $theme.dim }
                [Windows.Forms.TextRenderer]::DrawText($g, $sender.Text, $sender.Font, $sender.ClientRectangle, $ink, [Windows.Forms.TextFormatFlags]'HorizontalCenter, VerticalCenter, SingleLine, NoPrefix')
                return
            }
            default {
                $fill = if (!$on) { $null } elseif ($down) { $theme.edge } elseif ($hot) { $theme.ghost } else { $null }
                $edge = if ($on) { $theme.line } else { $theme.edge }
                $ink = if ($on) { $theme.text } else { $theme.dim }
            }
        }
        $path = New-PanelRoundPath 0.5 0.5 ($sender.Width - 1.5) ($sender.Height - 1.5) 3
        try { Set-PanelRounded $g $path $fill $edge } finally { $path.Dispose() }
        $area = $sender.ClientRectangle
        if ($sender -eq $script:PanelChevron) {

            $area = [Drawing.Rectangle]::new(0, 0, $sender.Width - (Get-PanelPx 12), $sender.Height)
            $cx = $sender.Width - (Get-PanelPx 20); $cy = $sender.Height / 2; $dy = if ($moreRow.Visible) { -2.5 } else { 2.5 }
            $pen = [Drawing.Pen]::new($ink, 1.4)
            try { $g.DrawLines($pen, [Drawing.PointF[]]@([Drawing.PointF]::new($cx - 4, $cy - $dy), [Drawing.PointF]::new($cx, $cy + $dy), [Drawing.PointF]::new($cx + 4, $cy - $dy))) } finally { $pen.Dispose() }
        }
        [Windows.Forms.TextRenderer]::DrawText($g, $sender.Text, $sender.Font, $area, $ink,
            [Windows.Forms.TextFormatFlags]'HorizontalCenter, VerticalCenter, SingleLine, NoPrefix')
    })
    $button.Add_Click($Click)
    $button
}

function Invoke-PanelSound([string]$Kind) { if ($CheckLayout) { return }; try { [Media.SystemSounds]::$Kind.Play() } catch { } }

function Send-PanelDm([string]$Text) {
    if ($CheckLayout) { $script:PanelDmSent += $Text; return }
    if ($env:TRADINGSYS_NOTIFY -eq '0') { return }
    $python = $env:TRADINGSYS_NOTIFY_PYTHON
    $dmScript = $env:TRADINGSYS_NOTIFY_SCRIPT
    if (![IO.File]::Exists($python) -or ![IO.File]::Exists($dmScript)) { return }
    try { (Start-PanelHidden $python "-I `"$dmScript`" `"$($Text.Replace('"', "'"))`"").Dispose() } catch { }
}

$script:PanelFillTones = @{ buy = @(1046.5, 1318.5); sell = @(1318.5, 880.0) }
$script:PanelFillPlayers = @{}
function New-PanelToneWav([double[]]$Freqs, [int]$NoteMs = 120, [double]$Volume = 0.32) {
    $rate = 44100; $per = [int]($rate * $NoteMs / 1000); $gap = [int]($rate * 0.025)
    $count = $Freqs.Count * $per + ($Freqs.Count - 1) * $gap
    $pcm = New-Object byte[] ($count * 2)
    $i = 0
    for ($k = 0; $k -lt $Freqs.Count; $k++) {
        for ($n = 0; $n -lt $per; $n++) {
            $t = $n / $rate
            $env = [Math]::Min(1.0, $n / ($rate * 0.004)) * [Math]::Exp(-4.0 * $n / $per)
            $v = [int16]([Math]::Sin(2 * [Math]::PI * $Freqs[$k] * $t) * $env * $Volume * 32767)
            $pcm[$i] = [byte]($v -band 0xFF); $pcm[$i + 1] = [byte](($v -shr 8) -band 0xFF); $i += 2
        }
        if ($k -lt $Freqs.Count - 1) { $i += $gap * 2 }
    }
    $ms = New-Object IO.MemoryStream
    $w = New-Object IO.BinaryWriter($ms)
    $w.Write([Text.Encoding]::ASCII.GetBytes('RIFF')); $w.Write([int](36 + $pcm.Length)); $w.Write([Text.Encoding]::ASCII.GetBytes('WAVEfmt '))
    $w.Write([int]16); $w.Write([int16]1); $w.Write([int16]1); $w.Write([int]$rate); $w.Write([int]($rate * 2)); $w.Write([int16]2); $w.Write([int16]16)
    $w.Write([Text.Encoding]::ASCII.GetBytes('data')); $w.Write([int]$pcm.Length); $w.Write($pcm); $w.Flush()
    $ms.ToArray()
}
function Get-PanelFillSide($Event, $Op) {
    if ([string]$Event.side -cin 'buy', 'sell') { return [string]$Event.side }
    $action = if ($Op) { [string]$Op.action } else { [string]$Event.action }
    if ($action -cin 'buy-one', 'breakout-one') { 'buy' } elseif ($action) { 'sell' } else { '' }
}
function Invoke-PanelFillSound([string]$Side) {
    $script:PanelLastFillSound = $Side
    if ($CheckLayout -or $Side -cnotin 'buy', 'sell') { return }
    try {
        if (!$script:PanelFillPlayers.Contains($Side)) {
            $player = New-Object Media.SoundPlayer
            $player.Stream = New-Object IO.MemoryStream(, (New-PanelToneWav $script:PanelFillTones[$Side]))
            $player.Load()
            $script:PanelFillPlayers[$Side] = $player
        }
        $script:PanelFillPlayers[$Side].Stream.Position = 0
        $script:PanelFillPlayers[$Side].Play()
    } catch { }
}
function Set-PanelText($Control, [string]$Text) {
    if ($Control -isnot [Windows.Forms.Control]) { return }
    if ($state.privacy) { $Text = Hide-PanelPrivate $Text }
    if ($Control.Text -cne $Text) { $Control.Text = $Text }
}

$top = New-PanelGrid 3
$top.Dock = 'Fill'
$top.AutoSize = $true
$top.AutoSizeMode = 'GrowAndShrink'
$top.BackColor = $theme.card
$top.Padding = [Windows.Forms.Padding]::new(24, 14, 24, 16)
[void]$top.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Percent', 50))
[void]$top.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('AutoSize'))
[void]$top.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Percent', 50))
[void]$top.RowStyles.Add([Windows.Forms.RowStyle]::new('AutoSize'))
$top.RowCount = 1
Set-PanelSmooth $top

$top.Add_Paint({ param($sender, $paint)
    $g = $paint.Graphics
    $brush = [Drawing.SolidBrush]::new($theme.signal); try { $g.FillRectangle($brush, 0, $sender.Height - 2, $sender.Width, 2) } finally { $brush.Dispose() }
})
$shell.Controls.Add($top, 0, 0); $shell.RowCount = 1; [void]$shell.RowStyles.Add([Windows.Forms.RowStyle]::new('AutoSize'))

$symbol = New-PanelInput 'Ticker' 150 'SOXS' 40
$script:PanelSymbolBox = $symbol
$symbol.Font = New-PanelFont 40 -Family $numberBold
$symbol.TextAlign = 'Left'
$symbol.CharacterCasing = 'Upper'
$symbol.MaxLength = 5
$symbol.Margin = [Windows.Forms.Padding]::new(12, 9, 26, 9)
$symbol.Add_KeyDown({ param($sender, $key) if ($key.KeyCode -eq 'Enter') { $key.SuppressKeyPress = $true; Invoke-PanelUi { Start-PanelLaunch 'probe' } } })
$symbolRow = Add-PanelRow (New-PanelGrid) 0
$symbolRow.Parent.Controls.Remove($symbolRow)
$symbolRow.BackColor = $theme.card
$symbolRow.Controls.Add($symbol)
$stack = New-Object Windows.Forms.FlowLayoutPanel
$stack.FlowDirection = 'TopDown'; $stack.AutoSize = $true; $stack.AutoSizeMode = 'GrowAndShrink'; $stack.WrapContents = $false; $stack.Margin = [Windows.Forms.Padding]::new(0, 9, 0, 0)

$script:PanelSymbolWidth = 88
$switch = New-PanelButton 'Switch' 'outline' { Invoke-PanelUi { Invoke-PanelSwitch } } $script:PanelSymbolWidth 36
$switch.Margin = [Windows.Forms.Padding]::new(0, 0, 6, 6)
$switch.Padding = [Windows.Forms.Padding]::new(0)
$script:PanelSwitchFont = $switch.Font
$script:PanelSymbolFont = New-PanelFont 16 -Bold -Family $numberBold
$switchRow = New-Object Windows.Forms.TableLayoutPanel
$switchRow.ColumnCount = 2; $switchRow.RowCount = 2; $switchRow.AutoSize = $true; $switchRow.AutoSizeMode = 'GrowAndShrink'
$switchRow.Margin = [Windows.Forms.Padding]::new(0); $switchRow.Padding = [Windows.Forms.Padding]::new(0); $switchRow.BackColor = $theme.card
foreach ($k in 0, 1) { [void]$switchRow.ColumnStyles.Add((New-Object Windows.Forms.ColumnStyle 'AutoSize')); [void]$switchRow.RowStyles.Add((New-Object Windows.Forms.RowStyle 'AutoSize')) }
$switchRow.Controls.Add($switch, 0, 0)
$recentButtons = @(foreach ($n in 1, 2, 3) {
    $chip = New-PanelButton '' 'outline' { $pick = $this.Text; Invoke-PanelUi { Invoke-PanelSwitchTo $pick } } $script:PanelSymbolWidth 36
    $chip.Margin = [Windows.Forms.Padding]::new(0, 0, 6, 6)
    $chip.Padding = [Windows.Forms.Padding]::new(0)
    $chip.Font = $script:PanelSymbolFont
    $chip.Visible = $false
    $chip.AccessibleName = "Recently used symbol $n"
    $switchRow.Controls.Add($chip, ($n % 2), [int]($n -ge 2))
    $chip
})
$stack.Controls.Add($switchRow)
$script:PanelRecentAt = [datetime]::MinValue; $script:PanelRecent = @()
$symbolRow.Controls.Add($stack)
$top.Controls.Add($symbolRow, 0, 0)

$clockBox = New-PanelGrid
$clockBox.Dock = 'Fill'; $clockBox.AutoSize = $true; $clockBox.AutoSizeMode = 'GrowAndShrink'; $clockBox.BackColor = $theme.card
$clockBox.Padding = [Windows.Forms.Padding]::new(36, 0, 36, 0)
Set-PanelSmooth $clockBox

$clockBox.Add_Paint({ param($sender, $paint) foreach ($x in 0, ($sender.Width - 1)) { Set-PanelLine $paint.Graphics $theme.edge $x 4 $x ($sender.Height - 4) } })
[void]$clockBox.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Percent', 100))
$clockCaption = New-PanelLabel 'Session left' 9.5
$clockCaption.Anchor = 'None'; $clockCaption.Margin = [Windows.Forms.Padding]::new(0, 4, 0, 0)
Add-PanelCell $clockBox $clockCaption
$countdown = New-PanelLabel '--:--:--' 40 -Color $theme.text -Family $numberBold
$countdown.AccessibleName = 'Session time left'
$countdown.Anchor = 'None'; $countdown.Margin = [Windows.Forms.Padding]::new(0, 0, 0, 0)
Add-PanelCell $clockBox $countdown
$top.Controls.Add($clockBox, 1, 0)

$statusBox = New-Object Windows.Forms.FlowLayoutPanel
$statusBox.FlowDirection = 'RightToLeft'; $statusBox.Dock = 'Fill'; $statusBox.AutoSize = $true; $statusBox.WrapContents = $false; $statusBox.Margin = [Windows.Forms.Padding]::new(0); $statusBox.BackColor = $theme.card

$statusWord = New-PanelLabel 'Not ready' 44 -Bold -Color $theme.muted
$statusWord.AccessibleName = 'Status'
$statusWord.Margin = [Windows.Forms.Padding]::new(14, 0, 0, 0)
$statusBox.Controls.Add($statusWord)
$statusSide = New-Object Windows.Forms.FlowLayoutPanel
$statusSide.FlowDirection = 'TopDown'; $statusSide.AutoSize = $true; $statusSide.AutoSizeMode = 'GrowAndShrink'; $statusSide.WrapContents = $false; $statusSide.Margin = [Windows.Forms.Padding]::new(0, 8, 0, 0)

$pill = New-PanelLabel '● Not ready' 10 -Bold
$pill.Visible = $false
$guard = New-PanelLabel '' 12 -Bold
$guard.AccessibleName = 'Stop protection'
$guard.Margin = [Windows.Forms.Padding]::new(0, 0, 0, 10)
$guard.Anchor = 'Right'
$statusSide.Controls.Add($guard)

$topmost = New-Object Windows.Forms.CheckBox
$topmost.Text = 'Pin'
$topmost.AccessibleName = 'Keep window on top'
$topmost.AutoSize = $false
$topmost.Size = [Drawing.Size]::new(92, 26)
$topmost.Anchor = 'Right'
$topmost.Cursor = [Windows.Forms.Cursors]::Hand
$topmost.Margin = [Windows.Forms.Padding]::new(0)
$topmost.BackColor = $theme.card
Set-PanelSmooth $topmost
$script:PanelTogglePaint = { param($sender, $paint)
    $g = $paint.Graphics
    $g.Clear($theme.card)

    $tw = 26; $th = 13; $ty = [int](($sender.Height - $th) / 2)
    [Windows.Forms.TextRenderer]::DrawText($g, $sender.Text, $sender.Font, [Drawing.Rectangle]::new(0, 0, $sender.Width - $tw - 6, $sender.Height), $theme.muted,
        [Windows.Forms.TextFormatFlags]'Right, VerticalCenter, SingleLine')
    $track = New-PanelRoundPath ($sender.Width - $tw - 1.5) ($ty + 0.5) $tw $th ($th / 2)
    try { Set-PanelRounded $g $track $(if ($sender.Checked) { $theme.signal } else { $theme.input }) $(if ($sender.Checked) { $theme.signal } else { $theme.line }) } finally { $track.Dispose() }
    $knobX = if ($sender.Checked) { $sender.Width - 13 } else { $sender.Width - $tw + 1 }
    $knob = [Drawing.SolidBrush]::new($(if ($sender.Checked) { $theme.ink } else { $theme.muted })); try { $g.FillEllipse($knob, $knobX, $ty + 2.5, 9, 9) } finally { $knob.Dispose() }
}
$topmost.Add_Paint($script:PanelTogglePaint)
$topmost.Add_CheckedChanged({ $form.TopMost = $topmost.Checked; $topmost.Invalidate(); Save-PanelPrefs })

$privacy = New-Object Windows.Forms.CheckBox
$privacy.Text = 'Privacy'
$privacy.AccessibleName = 'Hide private information'
$privacy.AutoSize = $false
$privacy.Size = [Drawing.Size]::new(92, 26)
$privacy.Cursor = [Windows.Forms.Cursors]::Hand
$privacy.Margin = [Windows.Forms.Padding]::new(0, 0, 10, 0)
$privacy.BackColor = $theme.card
Set-PanelSmooth $privacy
$privacy.Add_Paint($script:PanelTogglePaint)
$privacy.Add_CheckedChanged({
    $state.privacy = $privacy.Checked
    $quantity.PasswordChar = if ($privacy.Checked) { [char]'*' } else { [char]0 }
    $qtyMask.Visible = $privacy.Checked -and !$quantity.Focused
    $privacy.Invalidate(); $receipts.Invalidate()
    foreach ($c in @($positionLabel, $pnlLabel, $buy, $close, $sessionInfo, $guard)) { if ($null -ne $c) { $c.Text = '' } }
    if (!$CheckLayout) { try { Update-PanelView } catch { } }
    Save-PanelPrefs
})

function Set-PanelToggleWidth {
    foreach ($t in $privacy, $topmost) {
        $w = [Windows.Forms.TextRenderer]::MeasureText($t.Text, $t.Font).Width + 26 + 12
        if ($t.Width -ne $w) { $t.Width = $w; $t.Invalidate() }
    }
}
$toggles = New-Object Windows.Forms.FlowLayoutPanel
$toggles.FlowDirection = 'LeftToRight'; $toggles.AutoSize = $true; $toggles.AutoSizeMode = 'GrowAndShrink'; $toggles.WrapContents = $false
$toggles.Margin = [Windows.Forms.Padding]::new(0); $toggles.Anchor = 'Right'; $toggles.BackColor = $theme.card
$toggles.Controls.Add($privacy)
$toggles.Controls.Add($topmost)
$statusSide.Controls.Add($toggles)
$statusBox.Controls.Add($statusSide)
$top.Controls.Add($statusBox, 2, 0)

$layout = New-PanelGrid 2
$layout.Dock = 'Fill'
$layout.BackColor = $theme.bg
$layout.Padding = [Windows.Forms.Padding]::new(18, 16, 18, 4)
[void]$layout.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Percent', 54))
[void]$layout.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Percent', 46))
[void]$layout.RowStyles.Add([Windows.Forms.RowStyle]::new('AutoSize'))
[void]$layout.RowStyles.Add([Windows.Forms.RowStyle]::new('Percent', 100))
$layout.RowCount = 2
$shell.Controls.Add($layout, 0, 1); $shell.RowCount = 2; [void]$shell.RowStyles.Add([Windows.Forms.RowStyle]::new('Percent', 100))

$problem = New-PanelLabel '' 10.5 -Color $theme.amber
$problem.Margin = [Windows.Forms.Padding]::new(2, 0, 0, 12)

$otherLine = New-PanelLabel '' 10.5 -Color $theme.muted
$otherLine.AccessibleName = 'The other pinned symbol'
$otherLine.Margin = [Windows.Forms.Padding]::new(2, 0, 0, 12)
$otherLine.Visible = $false
$bannerBox = New-Object Windows.Forms.FlowLayoutPanel
$bannerBox.FlowDirection = 'TopDown'; $bannerBox.AutoSize = $true; $bannerBox.AutoSizeMode = 'GrowAndShrink'; $bannerBox.WrapContents = $false
$bannerBox.Margin = [Windows.Forms.Padding]::new(0); $bannerBox.Padding = [Windows.Forms.Padding]::new(0); $bannerBox.BackColor = $theme.bg
$bannerBox.Controls.Add($problem); $bannerBox.Controls.Add($otherLine)
$layout.Controls.Add($bannerBox, 0, 0)
$layout.SetColumnSpan($bannerBox, 2)
function New-PanelColumn([int]$Index) {
    $column = New-PanelGrid
    $column.Dock = 'Fill'
    $column.BackColor = $theme.bg
    $column.Margin = if ($Index -eq 0) { [Windows.Forms.Padding]::new(0, 0, 8, 0) } else { [Windows.Forms.Padding]::new(8, 0, 0, 0) }
    [void]$column.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Percent', 100))
    $layout.Controls.Add($column, $Index, 1)
    $column
}
$leftCol = New-PanelColumn 0
$rightCol = New-PanelColumn 1

$priceCard = Add-PanelCard $leftCol
$priceGrid = New-PanelGrid 2
$priceGrid.Dock = 'Fill'
$priceGrid.Height = 236

[void]$priceGrid.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Percent', 34))
[void]$priceGrid.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Percent', 66))
[void]$priceGrid.RowStyles.Add([Windows.Forms.RowStyle]::new('Absolute', 236))
$priceGrid.RowCount = 1
Add-PanelCell $priceCard $priceGrid
$priceGrid.BackColor = $theme.card
$quote = New-Object Windows.Forms.FlowLayoutPanel
$quote.FlowDirection = 'TopDown'; $quote.Dock = 'Fill'; $quote.WrapContents = $false; $quote.Margin = [Windows.Forms.Padding]::new(0); $quote.BackColor = $theme.card
$priceCaption = New-PanelLabel 'Last price' 10
$priceCaption.Margin = [Windows.Forms.Padding]::new(2, 2, 0, 0)
$quote.Controls.Add($priceCaption)
$priceLabel = New-PanelLabel '—' 80 -Color $theme.text -Family $numberBold
$priceLabel.Margin = [Windows.Forms.Padding]::new(0, 0, 0, 2)

$priceLabel.Add_Paint({ param($sender, $paint) $paint.Graphics.Clear($theme.card); [Windows.Forms.TextRenderer]::DrawText($paint.Graphics, $sender.Text, $sender.Font, [Drawing.Point]::new(-2, 0), $sender.ForeColor, [Windows.Forms.TextFormatFlags]'NoPadding, SingleLine') })
$priceLabel.AccessibleName = 'Last price'
$quote.Controls.Add($priceLabel)

$quoteMeta = New-Object Windows.Forms.FlowLayoutPanel
$quoteMeta.AutoSize = $true; $quoteMeta.AutoSizeMode = 'GrowAndShrink'; $quoteMeta.WrapContents = $true; $quoteMeta.Margin = [Windows.Forms.Padding]::new(0, 0, 0, 8); $quoteMeta.BackColor = $theme.card
$priceMeta = New-PanelLabel '' 10.5
$priceMeta.Margin = [Windows.Forms.Padding]::new(2, 0, 14, 0)
$quoteMeta.Controls.Add($priceMeta)
$positionLabel = New-PanelLabel '' 10.5 -Bold -Color $theme.text
$positionLabel.Margin = [Windows.Forms.Padding]::new(0, 0, 0, 0)
$positionLabel.AccessibleName = 'Position'
$quoteMeta.Controls.Add($positionLabel)

$pnlLabel = New-PanelLabel '' 10.5 -Bold -Color $theme.text
$pnlLabel.Margin = [Windows.Forms.Padding]::new(2, 2, 0, 0)
$pnlLabel.AccessibleName = 'Position P&L'
$quoteMeta.Controls.Add($pnlLabel)
$quoteMeta.SetFlowBreak($positionLabel, $true)
$quote.Controls.Add($quoteMeta)
$stopGap = New-PanelLabel '' 11 -Bold -Color $theme.red
$stopGap.AccessibleName = 'Distance to stop'
$stopGap.Margin = [Windows.Forms.Padding]::new(2, 0, 0, 0)
$quote.Controls.Add($stopGap)
$priceGrid.Controls.Add($quote, 0, 0)

$chart = New-Object Windows.Forms.Panel
$chart.Dock = 'Fill'
$chart.Margin = [Windows.Forms.Padding]::new(14, 0, 0, 0)
$chart.BackColor = $theme.card
$chart.AccessibleName = 'Intraday chart'
Set-PanelSmooth $chart
$priceGrid.Controls.Add($chart, 1, 0)
$script:PanelStops = @()
$script:PanelLevels = @()
$script:PanelChartFont = New-PanelFont 9.5 -Family $numberFont
$script:PanelChartLabel = New-PanelFont 10 -Family $numberBold
$chart.Add_Paint({ param($sender, $paint)

    try { Show-PanelChart $sender $paint.Graphics }
    catch {
        try { $paint.Graphics.Clear($theme.card); [Windows.Forms.TextRenderer]::DrawText($paint.Graphics, "The chart could not be drawn this time: $($_.Exception.Message)", $script:PanelChartFont, $sender.ClientRectangle, $theme.dim, [Windows.Forms.TextFormatFlags]'HorizontalCenter, VerticalCenter, WordBreak') } catch { }
    }
})

function Get-PanelLevelTip($Level) {
    $p = ([double]$Level.price).ToString('0.00', $script:PanelCulture)
    if ($Level.cost) { return "Entry cost ${p}: average cost of the current position" }
    if ($null -eq $Level.from) { return "Price stop ${p}: sells all if the price falls below" }
    "$($Level.minutes)-min low stop $p" + $(if ($Level.armed) { ': watching; sells all if the price falls below' } else { ': not being watched, shown for reference only' })
}
function Add-PanelChartHit([double]$X0, [double]$Y0, [double]$X1, [double]$Y1, $Level) {
    $script:PanelChartHits += @{ rect = [Drawing.RectangleF]::new([single]$X0, [single]$Y0, [single]($X1 - $X0), [single]($Y1 - $Y0)); y = ($Y0 + $Y1) / 2; text = Get-PanelLevelTip $Level }
}
function Show-PanelChart($sender, $g) {
    $g.Clear($theme.card)
    $script:PanelChartHits = @()
    $script:PanelStopHit = $null
    $points = @(Get-PanelChartPoints)
    $w = $sender.ClientSize.Width; $h = $sender.ClientSize.Height
    $left = 2; $right = $w - (Get-PanelPx 52); $topY = Get-PanelPx 22; $bottom = $h - (Get-PanelPx 24)

    $script:PanelChartTabs = @()
    $tx0 = $left + 2
    foreach ($m in 1, 3, 5) {
        $text = "${m}m"; $size = [Windows.Forms.TextRenderer]::MeasureText($text, $script:PanelChartLabel, [Drawing.Size]::Empty, [Windows.Forms.TextFormatFlags]'NoPadding, SingleLine')
        $rect = [Drawing.Rectangle]::new([int]$tx0, 0, $size.Width + (Get-PanelPx 10), $size.Height + (Get-PanelPx 6))
        $on = [int]$state.chart.minutes -eq $m
        [Windows.Forms.TextRenderer]::DrawText($g, $text, $script:PanelChartLabel, $rect, $(if ($on) { $theme.signal } else { $theme.dim }), [Windows.Forms.TextFormatFlags]'HorizontalCenter, VerticalCenter, SingleLine, NoPadding')
        if ($on) { $bar = [Drawing.SolidBrush]::new($theme.signal); try { $g.FillRectangle($bar, $rect.X + 3, $rect.Bottom - 2, $rect.Width - 6, 2) } finally { $bar.Dispose() } }
        $script:PanelChartTabs += @{ minutes = $m; rect = $rect }
        $tx0 = $rect.Right + 2
    }
    if ($points.Count -lt 2 -or $right - $left -lt 60) {
        [Windows.Forms.TextRenderer]::DrawText($g, $(if ($null -eq $state.binding) { '' } else { 'Minute chart not loaded yet' }), $script:PanelChartFont, $sender.ClientRectangle, $theme.dim,
            [Windows.Forms.TextFormatFlags]'HorizontalCenter, VerticalCenter, SingleLine')
        return
    }
    $minutes = [int]$state.chart.minutes
    $candles = @(Get-PanelCandles @(Get-PanelChartWindow $points) $minutes)
    $n = $candles.Count
    if ($n -lt 1) { return }

    $drag = $script:PanelStopDrag
    $levels = @(foreach ($level in $script:PanelLevels) {
        if ($level.stop -and $null -ne $drag) { $copy = $level.Clone(); $copy.price = $drag.price; $copy.handle = $false; $copy.color = $theme.red; $copy } else { $level }
    })
    $low = [double]::MaxValue; $high = [double]::MinValue
    foreach ($c in $candles) { if ($c.l -lt $low) { $low = $c.l }; if ($c.h -gt $high) { $high = $c.h } }
    foreach ($level in $levels) {
        $stop = $level.price; $range = $high - $low
        if ($stop -gt $low - $range * 0.6 -and $stop -lt $low) { $low = $stop }
        if ($level.stop -and $stop -lt $low) { $low = $stop }
        if ($level.cost -and $stop -gt $high -and $stop -lt $high + $range * 0.6) { $high = $stop }
    }
    if ($high - $low -lt 0.02) { $high += 0.01; $low -= 0.01 }
    $pad = ($high - $low) * 0.08; $high += $pad; $low -= $pad
    if ($null -ne $drag) { $low = $drag.low; $high = $drag.high }
    $script:PanelChartScale = @{ low = $low; high = $high; topY = $topY; bottom = $bottom; left = $left; right = $right }

    $slot = ($right - $left) / [Math]::Max($n, 1)
    $cx = { param($i) $left + $slot * ($i + 0.5) }
    $y = { param($p) $topY + ($bottom - $topY) * ($high - $p) / ($high - $low) }

    $stopLevel = @($levels | Where-Object { $_.stop -and ($null -ne $drag -or ($_.price -ge $low -and $_.price -le $high)) })[0]
    $stopY = if ($null -ne $stopLevel) { & $y ([Math]::Min($high, [Math]::Max($low, [double]$stopLevel.price))) } else { $null }

    $marks = @(foreach ($level in $levels) { if (($null -ne $level.from -or $level.cost -or ($level.stop -and $null -eq $drag)) -and $level.price -ge $low -and $level.price -le $high) { $level } })
    $tagGap = Get-PanelPx 18
    $tagYs = @(Get-PanelTagSpots @($marks | ForEach-Object { & $y $_.price }) $tagGap)
    $stopTagY = $stopY
    for ($i = 0; $i -lt $marks.Count; $i++) { if ($marks[$i].stop) { $stopTagY = $tagYs[$i] } }
    $taken = @($tagYs) + @(if ($null -ne $stopTagY) { $stopTagY })

    foreach ($i in 0..2) {
        $p = $low + ($high - $low) * (0.15 + 0.35 * $i); $yy = & $y $p
        Set-PanelLine $g $theme.edge $left $yy $right $yy
        if (@($taken | Where-Object { [Math]::Abs($_ - $yy) -lt $tagGap }).Count) { continue }
        [Windows.Forms.TextRenderer]::DrawText($g, $p.ToString('0.00', $script:PanelCulture), $script:PanelChartFont, [Drawing.Point]::new([int]$right + (Get-PanelPx 8), [int]$yy - 7), $theme.dim)
    }
    for ($i = 0; $i -lt $marks.Count; $i++) {
        if ($marks[$i].stop -or ($null -ne $drag -and $null -ne $stopY -and [Math]::Abs($tagYs[$i] - $stopY) -lt $tagGap)) { continue }
        [Windows.Forms.TextRenderer]::DrawText($g, ([double]$marks[$i].price).ToString('0.00', $script:PanelCulture), $script:PanelChartLabel, [Drawing.Point]::new([int]$right + (Get-PanelPx 8), [int]$tagYs[$i] - 8), $marks[$i].color)
        Add-PanelChartHit ($right + (Get-PanelPx 4)) ($tagYs[$i] - (Get-PanelPx 9)) $w ($tagYs[$i] + (Get-PanelPx 9)) $marks[$i]
    }

    foreach ($k in @(0, [int](($n - 1) / 2), ($n - 1) | Select-Object -Unique)) {
        $tx = & $cx $k
        $label = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$candles[$k].t).ToLocalTime().ToString('HH:mm')
        $flags = if ($k -eq 0) { 'Left' } elseif ($k -eq $n - 1) { 'Right' } else { 'HorizontalCenter' }
        $by = [int]$bottom + (Get-PanelPx 4)
        $box = if ($k -eq 0) { [Drawing.Rectangle]::new([int]$left, $by, 60, 16) } elseif ($k -eq $n - 1) { [Drawing.Rectangle]::new([int]$right - 60, $by, 60, 16) } else { [Drawing.Rectangle]::new([int]$tx - 30, $by, 60, 16) }
        [Windows.Forms.TextRenderer]::DrawText($g, $label, $script:PanelChartFont, $box, $theme.dim, [Windows.Forms.TextFormatFlags]"$flags, SingleLine")
    }

    $size = [long]$minutes * 60000
    $mark = [Drawing.Pen]::new($theme.edge, 1); $mark.DashPattern = [single[]]@(2, 3)
    try { for ($i = 1; $i -lt $n; $i++) { if ($candles[$i].t - $candles[$i - 1].t -gt [Math]::Max(900000, 2 * $size)) { $gx = [single]((& $cx $i) - $slot / 2); $g.DrawLine($mark, $gx, [single]$topY, $gx, [single]$bottom) } } } finally { $mark.Dispose() }

    $body = [Math]::Max(1.0, $slot * 0.62)
    for ($i = 0; $i -lt $n; $i++) {
        $c = $candles[$i]; $xx = [single](& $cx $i)
        $color = if ($c.c -ge $c.o) { $theme.green } else { $theme.red }
        $pen = [Drawing.Pen]::new($color, 1)
        $yh = & $y $c.h; $yl = & $y $c.l
        if ($yl - $yh -lt 1) { $yl = $yh + 1 }
        try { $g.DrawLine($pen, $xx, [single]$yh, $xx, [single]$yl) } finally { $pen.Dispose() }
        if ($body -ge 2) {
            $yo = & $y ([Math]::Max($c.o, $c.c)); $yc = & $y ([Math]::Min($c.o, $c.c))
            $brush = [Drawing.SolidBrush]::new($color)
            try { $g.FillRectangle($brush, [single]($xx - $body / 2), [single]$yo, [single]$body, [single][Math]::Max(1.0, $yc - $yo)) } finally { $brush.Dispose() }
        }
    }
    $g.SmoothingMode = [Drawing.Drawing2D.SmoothingMode]::AntiAlias

    foreach ($level in $levels) {
        $stop = $level.price
        if ($level.stop -and $null -ne $stopY) { $sy = $stopY }
        elseif ($stop -lt $low -or $stop -gt $high) { continue }
        else { $sy = & $y $stop }
        $hitPad = Get-PanelPx 4
        if ($level.handle) {

            $pen = [Drawing.Pen]::new($level.color, 1); $pen.DashPattern = [single[]]@(4, 4)
            try { $g.DrawLine($pen, $left, $sy, $right, $sy) } finally { $pen.Dispose() }
            continue
        }
        if ($level.cost) {
            $pen = [Drawing.Pen]::new($level.color, 1.2); $pen.DashPattern = [single[]]@(3, 3)
            try { $g.DrawLine($pen, [single]$left, [single]$sy, [single]($right + (Get-PanelPx 4)), [single]$sy) } finally { $pen.Dispose() }
            Add-PanelChartHit $left ($sy - $hitPad) ($right + $hitPad) ($sy + $hitPad) $level
            continue
        }
        if ($null -eq $level.from) {
            $pen = [Drawing.Pen]::new($theme.red, 1.4); $pen.DashPattern = [single[]]@(6, 4)
            try { $g.DrawLine($pen, $left, $sy, $right, $sy) } finally { $pen.Dispose() }
            Add-PanelChartHit $left ($sy - $hitPad) $right ($sy + $hitPad) $level
            continue
        }
        $k = -1; for ($i = 0; $i -lt $n; $i++) { if ($candles[$i].t -le $level.from) { $k = $i } else { break } }
        $x0 = if ($k -ge 0) { (& $cx $k) - $slot / 2 } else { $left }
        $x1 = $x0 + [Math]::Max(14.0, $slot * [Math]::Max(1.0, $level.minutes / $minutes))
        if ($x1 -gt $right) { $x0 -= $x1 - $right; $x1 = $right }
        $pen = [Drawing.Pen]::new($level.color, $(if ($level.armed) { 3.5 } else { 2.5 })); $pen.StartCap = 'Flat'; $pen.EndCap = 'Flat'
        try { $g.DrawLine($pen, [single][Math]::Max($left, $x0), $sy, [single]$x1, $sy) } finally { $pen.Dispose() }
        $pen = [Drawing.Pen]::new($level.color, $(if ($level.armed) { 1.4 } else { 1.0 }))
        try { $g.DrawLine($pen, [single]$x1, $sy, [single]($right + (Get-PanelPx 4)), $sy) } finally { $pen.Dispose() }
        Add-PanelChartHit ([Math]::Max($left, $x0)) ($sy - $hitPad) ($right + $hitPad) ($sy + $hitPad) $level
    }
    $last = $candles[$n - 1]
    $dot = [Drawing.SolidBrush]::new($theme.signal); try { $g.FillEllipse($dot, [single]((& $cx ($n - 1)) - 3), [single]((& $y $last.c) - 3), 6, 6) } finally { $dot.Dispose() }

    $script:PanelStopHit = $null
    if ($null -ne $stopLevel) {
        $g.SmoothingMode = [Drawing.Drawing2D.SmoothingMode]::None
        $tagText = ([double]$stopLevel.price).ToString('0.00', $script:PanelCulture)
        $size = [Windows.Forms.TextRenderer]::MeasureText($tagText, $script:PanelChartLabel, [Drawing.Size]::Empty, [Windows.Forms.TextFormatFlags]'NoPadding, SingleLine')
        $tx = [int]$right + (Get-PanelPx 3)
        $tag = [Drawing.Rectangle]::new($tx, [int]($stopTagY - ($size.Height + (Get-PanelPx 4)) / 2), [Math]::Min($w - $tx, $size.Width + (Get-PanelPx 10)), $size.Height + (Get-PanelPx 4))
        if ($stopLevel.handle) { $ink = $stopLevel.color }
        else {
            $fill = [Drawing.SolidBrush]::new($theme.red); try { $g.FillRectangle($fill, $tag) } finally { $fill.Dispose() }
            $ink = $theme.text
            Add-PanelChartHit $tag.X $tag.Y $tag.Right $tag.Bottom $stopLevel
        }
        [Windows.Forms.TextRenderer]::DrawText($g, $tagText, $script:PanelChartLabel, $tag, $ink, [Windows.Forms.TextFormatFlags]'HorizontalCenter, VerticalCenter, SingleLine, NoPadding')
        $script:PanelStopHit = @{ y = $stopY; price = [double]$stopLevel.price; left = $left; right = $right; tag = $tag }
    }
}

$script:PanelChartHits = @()
$script:PanelChartTipText = ''
$script:PanelChartTip = New-Object Windows.Forms.ToolTip
$script:PanelChartTip.OwnerDraw = $true
$script:PanelChartTip.Add_Popup({ param($sender, $e)
    $size = [Windows.Forms.TextRenderer]::MeasureText($script:PanelChartTipText, $script:PanelChartLabel)
    $e.ToolTipSize = [Drawing.Size]::new($size.Width + 16, $size.Height + 10)
})
$script:PanelChartTip.Add_Draw({ param($sender, $e)
    $e.Graphics.Clear($theme.input)
    $edge = [Drawing.Pen]::new($theme.line, 1); try { $e.Graphics.DrawRectangle($edge, 0, 0, $e.Bounds.Width - 1, $e.Bounds.Height - 1) } finally { $edge.Dispose() }
    [Windows.Forms.TextRenderer]::DrawText($e.Graphics, $e.ToolTipText, $script:PanelChartLabel, $e.Bounds, $theme.text, [Windows.Forms.TextFormatFlags]'HorizontalCenter, VerticalCenter, SingleLine')
})
function Get-PanelChartTipAt([Drawing.Point]$At) {
    $best = $null
    foreach ($hit in @($script:PanelChartHits)) { if ($hit.rect.Contains([single]$At.X, [single]$At.Y) -and ($null -eq $best -or [Math]::Abs($hit.y - $At.Y) -lt [Math]::Abs($best.y - $At.Y))) { $best = $hit } }
    if ($null -ne $best) { $best.text } else { '' }
}

$script:PanelStopDrag = $null
$script:PanelStopHit = $null
$script:PanelStopDragDone = $false
$script:PanelStopFaint = Get-PanelBlend $theme.card $theme.red 0.5
$script:PanelChartScale = $null
function Test-PanelStopGrab([Drawing.Point]$At) {
    $hit = $script:PanelStopHit
    if ($null -eq $hit -or $null -eq $script:PanelStopLine -or !$priceStop.Enabled) { return $false }
    [Drawing.Rectangle]::Inflate($hit.tag, (Get-PanelPx 4), (Get-PanelPx 4)).Contains($At)
}
function Start-PanelStopDrag([Drawing.Point]$At) {
    $script:PanelStopDragDone = $false
    if (!(Test-PanelStopGrab $At) -or $null -eq $script:PanelChartScale) { return $false }
    $s = $script:PanelChartScale
    $script:PanelStopDrag = @{ y0 = $At.Y; start = $script:PanelStopHit.price; price = $script:PanelStopHit.price; moved = $false; armed = [bool]$script:PanelStopLine.armed
        low = $s.low; high = $s.high; topY = $s.topY; bottom = $s.bottom; channel = $state.channel; symbol = $state.binding.symbol }
    $true
}
function Move-PanelStopDrag([int]$Y) {
    $d = $script:PanelStopDrag
    if ($null -eq $d) { return }
    if (!$d.moved -and [Math]::Abs($Y - $d.y0) -lt (Get-PanelPx 4)) { return }
    $d.moved = $true
    $p = $d.start - ($Y - $d.y0) * ($d.high - $d.low) / ($d.bottom - $d.topY)
    $d.price = [Math]::Max(0.01, [Math]::Round($p, 2))
    $chart.Invalidate()
}
function Complete-PanelStopDrag {
    $d = $script:PanelStopDrag
    $script:PanelStopDrag = $null
    if ($null -eq $d) { return }
    $chart.Invalidate()
    if (!$d.moved) { return }
    $script:PanelStopDragDone = $true
    if ($d.channel -cne $state.channel -or $d.symbol -cne $state.binding.symbol) { return }
    $last = if ($null -ne $state.status) { $state.status.price } else { $null }
    if ($null -eq $last -or $d.price -ge [double]$last) { return }
    if ($d.armed -and $d.price -eq $d.start) { return }
    $threshold.Text = $d.price.ToString('0.00', $script:PanelCulture)
    Invoke-PanelUi { Send-PanelIntent 'stop-one' }
}
$chart.Add_MouseDown({ param($sender, $e)
    if ($e.Button -ne [Windows.Forms.MouseButtons]::Left) { return }
    if (Start-PanelStopDrag $e.Location) { $script:PanelChartTipText = ''; $script:PanelChartTip.Hide($chart) }
})
$chart.Add_MouseUp({ param($sender, $e) if ($e.Button -eq [Windows.Forms.MouseButtons]::Left) { Complete-PanelStopDrag } })
$chart.Add_MouseMove({ param($sender, $e)
    if ($null -ne $script:PanelStopDrag) {
        if (($e.Button -band [Windows.Forms.MouseButtons]::Left) -eq [Windows.Forms.MouseButtons]::Left) { Move-PanelStopDrag $e.Y } else { $script:PanelStopDrag = $null; $chart.Invalidate() }
        return
    }
    $grab = if (Test-PanelStopGrab $e.Location) { [Windows.Forms.Cursors]::SizeNS } else { [Windows.Forms.Cursors]::Default }
    if ($chart.Cursor -ne $grab) { $chart.Cursor = $grab }
    $text = Get-PanelChartTipAt $e.Location
    if ($text -cne $script:PanelChartTipText) {
        $script:PanelChartTipText = $text
        if ($text) { $script:PanelChartTip.Show($text, $chart, $e.X + 14, $e.Y + 18) } else { $script:PanelChartTip.Hide($chart) }
    }
})
$chart.Add_MouseLeave({ $script:PanelChartTipText = ''; $script:PanelChartTip.Hide($chart) })

$chart.Add_MouseClick({ param($sender, $e)
    if ($script:PanelStopDragDone) { $script:PanelStopDragDone = $false; return }
    foreach ($tab in @($script:PanelChartTabs)) { if ($tab.rect.Contains($e.Location)) { $pick = $tab.minutes; Invoke-PanelUi { Set-PanelChartMinutes $pick }; break } }
})

try {
    Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @'
namespace TradingSys {
    public class WheelFilter : System.Windows.Forms.IMessageFilter {
        public System.Windows.Forms.Control Target;
        public System.Action<int> OnWheel;
        public bool PreFilterMessage(ref System.Windows.Forms.Message m) {
            if (m.Msg != 0x020A || Target == null || OnWheel == null || !Target.IsHandleCreated || !Target.Visible) return false;
            if (!Target.RectangleToScreen(Target.ClientRectangle).Contains(System.Windows.Forms.Cursor.Position)) return false;
            OnWheel((short)((m.WParam.ToInt64() >> 16) & 0xFFFF));
            return true;
        }
    }
}
'@ -ErrorAction Stop
    $script:PanelWheel = [TradingSys.WheelFilter]::new()
    $script:PanelWheel.Target = $chart
    $script:PanelWheel.OnWheel = [Action[int]]{ param($delta) Invoke-PanelUi { Set-PanelChartZoom $delta } }
    [Windows.Forms.Application]::AddMessageFilter($script:PanelWheel)
} catch { }
$chart.Add_MouseWheel({ param($sender, $e) Invoke-PanelUi { Set-PanelChartZoom $e.Delta } })
$chart.Add_DoubleClick({ Invoke-PanelUi { $state.chart.span = $null; $chart.Invalidate() } })

$activeCard = Add-PanelCard $leftCol
[void](Add-PanelTitle $activeCard '' 'Active')
$row = Add-PanelRow $activeCard 4
$activeText = New-PanelLabel 'No active instructions' 11.5 -Color $theme.text
$activeText.AccessibleName = 'Active'
$activeText.Margin = [Windows.Forms.Padding]::new(0, 8, 16, 4)
$row.Controls.Add($activeText)
$cancel = New-PanelButton 'Cancel rule' 'outline' { Invoke-PanelUi { Send-PanelIntent 'cancel' } } 0 32
$row.Controls.Add($cancel)
$sessionBar = New-Object Windows.Forms.Panel
$sessionBar.Height = 34
$sessionBar.Dock = 'Fill'
$sessionBar.Margin = [Windows.Forms.Padding]::new(0, 10, 0, 0)
Set-PanelSmooth $sessionBar
Add-PanelCell $activeCard $sessionBar
$script:PanelSessionFont = New-PanelFont 9.5
$sessionBar.Add_Paint({ param($sender, $paint)
    $g = $paint.Graphics
    $g.Clear($theme.card)
    $binding = $state.binding
    $w = $sender.ClientSize.Width
    $barY = $sender.ClientSize.Height - 3
    $track = [Drawing.SolidBrush]::new($theme.edge); try { $g.FillRectangle($track, 0, $barY, $w, 3) } finally { $track.Dispose() }
    if ($null -eq $binding -or !(Test-PanelLiveBinding $binding)) {
        [Windows.Forms.TextRenderer]::DrawText($g, 'Session has not started', $script:PanelSessionFont, [Drawing.Point]::new(0, 0), $theme.dim); return
    }
    $left = [Math]::Max(0L, [long]$binding.sessionEnd - [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
    $end = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$binding.sessionEnd).ToLocalTime().ToString('HH:mm')
    $span = [TimeSpan]::FromMilliseconds($left)
    [Windows.Forms.TextRenderer]::DrawText($g, "Session until $end · $([int][Math]::Floor($span.TotalHours))h $($span.Minutes)m left", $script:PanelSessionFont, [Drawing.Point]::new(0, 0), $theme.muted)
    [Windows.Forms.TextRenderer]::DrawText($g, 'Full bar = 24 h', $script:PanelSessionFont, [Drawing.Rectangle]::new(0, 0, $w, $barY), $theme.dim, [Windows.Forms.TextFormatFlags]'Right, SingleLine')
    $fill = [Drawing.SolidBrush]::new($theme.signal); try { $g.FillRectangle($fill, 0, $barY, [int]($w * [Math]::Min(1.0, $left / 86400000.0)), 3) } finally { $fill.Dispose() }
})

$logCard = Add-PanelCard $leftCol
[void](Add-PanelTitle $logCard '' 'Log')
$receipts = New-Object Windows.Forms.ListBox
$receipts.AccessibleName = 'Log'
$receipts.Dock = 'None'
$receipts.IntegralHeight = $false
$receipts.BorderStyle = 'None'
$receipts.BackColor = $theme.card
$receipts.ForeColor = $theme.text
$receipts.Font = New-PanelFont 10.5
$receipts.Height = 112
$receipts.Margin = [Windows.Forms.Padding]::new(0, 8, 0, 0)

$receipts.DrawMode = 'OwnerDrawVariable'
$receipts.HorizontalScrollbar = $false
$script:PanelLogTime = Get-PanelPx 84
$script:PanelLogWidth = 0
$script:PanelWrap = [Windows.Forms.TextFormatFlags]'WordBreak, NoPrefix, TextBoxControl'
function Get-PanelLogTone([string]$Text) {
    if ($Text -cmatch 'rejected the order|Not executed|not executed|with an error|raised an error|no longer active|not carried over|not repaired|[Dd]isconnected|[Ll]ost connection|do(?:es)? not match|[Nn]eeds review|no fill confirmed|did not succeed|could not place the order') { return $theme.red }
    if ($Text -cmatch 'Filled|Position added') { return $theme.green }
    if ($Text -cmatch '[Tt]rigger|Note:|[Oo]rder cancelled|order was cancelled|re-plac|unfilled|not filled|without a fill|rollover|switched back|switching back|[Ww]iden|[Rr]eload|fast switch|[Rr]estarting|[Cc]hecking|[Rr]epairing|[Rr]econnecting|[Ss]witching|[Rr]eopening|[Ss]tarting|re-reading|[Rr]etrying') { return $theme.amber }
    $theme.text
}
$receipts.Add_MeasureItem({ param($sender, $item)
    $text = [string]$sender.Items[$item.Index]
    $body = if ($text.Length -gt 10) { $text.Substring(10) } else { $text }
    $width = [Math]::Max(120, (Get-PanelLogInner) - $script:PanelLogTime - 6)
    $size = [Windows.Forms.TextRenderer]::MeasureText($body, $sender.Font, [Drawing.Size]::new($width, 0), $script:PanelWrap)
    $item.ItemHeight = [Math]::Min(250, [Math]::Max(22, $size.Height + 10))
})
$receipts.Add_DrawItem({ param($sender, $item)
    if ($item.Index -lt 0) { return }
    $g = $item.Graphics
    $back = [Drawing.SolidBrush]::new($theme.card); try { $g.FillRectangle($back, $item.Bounds) } finally { $back.Dispose() }
    Set-PanelLine $g $theme.edge $item.Bounds.Left $item.Bounds.Top $item.Bounds.Right $item.Bounds.Top
    $text = [string]$sender.Items[$item.Index]
    $clock, $body = if ($text.Length -gt 10 -and $text[8] -eq ' ') { $text.Substring(0, 8), $text.Substring(10) } else { '', $text }
    $top = $item.Bounds.Top + 5
    [Windows.Forms.TextRenderer]::DrawText($g, $clock, $script:PanelLogClockFont, [Drawing.Rectangle]::new($item.Bounds.Left, $top, $script:PanelLogTime, 22), $theme.muted, $script:PanelWrap)
    $area = [Drawing.Rectangle]::new($item.Bounds.Left + $script:PanelLogTime, $top, [Math]::Max(120, (Get-PanelLogInner) - $script:PanelLogTime - 6), $item.Bounds.Height - 6)
    $shown = if ($state.privacy) { Hide-PanelPrivate $body } else { $body }
    [Windows.Forms.TextRenderer]::DrawText($g, $shown, $sender.Font, $area, (Get-PanelLogTone $body), $script:PanelWrap)
})
$script:PanelLogClockFont = New-PanelFont 11 -Family $numberFont
$receipts.Add_Resize({
    if ((Get-PanelLogInner) -eq $script:PanelLogWidth) { return }
    $script:PanelLogWidth = Get-PanelLogInner
    if (!$this.Items.Count) { return }
    $items = @($this.Items)
    $this.BeginUpdate()
    try { $this.Items.Clear(); foreach ($line in $items) { [void]$this.Items.Add($line) } } finally { $this.EndUpdate() }
    $this.TopIndex = 0
    $script:PanelLogTop = 0; $logBar.Invalidate()
})
$receipts.Add_HandleCreated({ Set-PanelDarkScroll $this })

$logHost = New-Object Windows.Forms.Panel
$logHost.Dock = 'Fill'
$logHost.BackColor = $theme.card
$logHost.Margin = $receipts.Margin
$script:PanelLogBarWidth = [Math]::Max(10, (Get-PanelPx 16))
function Get-PanelLogInner { [Math]::Max(60, $logHost.ClientSize.Width - $script:PanelLogBarWidth) }
$logBar = New-Object Windows.Forms.Panel
$logBar.BackColor = $theme.card
$logBar.Cursor = [Windows.Forms.Cursors]::Default
$logBar.AccessibleName = 'Log scrollbar'
Set-PanelSmooth $logBar
$script:PanelLogDrag = $null; $script:PanelLogHot = $false

function Get-PanelLogScroll {
    $n = $receipts.Items.Count; $total = 0; $before = 0; $topIndex = $receipts.TopIndex
    for ($i = 0; $i -lt $n; $i++) { $h = $receipts.GetItemHeight($i); if ($i -lt $topIndex) { $before += $h }; $total += $h }
    $view = $receipts.ClientSize.Height
    $track = [Math]::Max(1, $logBar.Height - 4)
    $thumb = if ($total -gt 0) { [Math]::Max([Math]::Min($track, (Get-PanelPx 40)), [int]($track * $view / [Math]::Max(1, $total))) } else { $track }
    $span = [Math]::Max(1, $total - $view)
    @{ total = $total; view = $view; offset = $before; track = $track; thumb = $thumb; y = 2 + [int](($track - $thumb) * [Math]::Min(1.0, $before / $span)); span = $span }
}

function Set-PanelLogOffset([double]$Px) {
    $n = $receipts.Items.Count; $sum = 0; $index = 0
    for ($i = 0; $i -lt $n; $i++) { $h = $receipts.GetItemHeight($i); if ($sum + $h / 2 -gt $Px) { break }; $sum += $h; $index = $i + 1 }
    $receipts.TopIndex = [Math]::Max(0, [Math]::Min($n - 1, $index))
    $script:PanelLogTop = $receipts.TopIndex
    $logBar.Invalidate()
}
$logBar.Add_Paint({ param($sender, $paint)
    $g = $paint.Graphics
    $g.Clear($theme.card)
    $m = Get-PanelLogScroll
    if ($m.total -le $m.view) { return }
    $g.SmoothingMode = [Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $wide = $script:PanelLogHot -or $null -ne $script:PanelLogDrag
    $w = if ($wide) { [Math]::Max(5, (Get-PanelPx 9)) } else { [Math]::Max(3, (Get-PanelPx 5)) }
    $x = $sender.Width - $w - [Math]::Max(1, (Get-PanelPx 3))
    $path = New-PanelRoundPath $x $m.y $w $m.thumb ($w / 2)
    try { $brush = [Drawing.SolidBrush]::new($(if ($wide) { $theme.muted } else { $theme.line })); try { $g.FillPath($brush, $path) } finally { $brush.Dispose() } } finally { $path.Dispose() }
})
$logBar.Add_MouseEnter({ $script:PanelLogHot = $true; $logBar.Invalidate() })
$logBar.Add_MouseLeave({ $script:PanelLogHot = $false; $logBar.Invalidate() })
$logBar.Add_MouseDown({ param($sender, $e)
    if ($e.Button -ne [Windows.Forms.MouseButtons]::Left) { return }
    $m = Get-PanelLogScroll
    if ($m.total -le $m.view) { return }

    $grab = if ($e.Y -ge $m.y -and $e.Y -le $m.y + $m.thumb) { $e.Y - $m.y } else { [int]($m.thumb / 2) }
    $script:PanelLogDrag = $grab
    Set-PanelLogOffset (($e.Y - $grab - 2) / [Math]::Max(1, $m.track - $m.thumb) * $m.span)
})
$logBar.Add_MouseMove({ param($sender, $e)
    if ($null -eq $script:PanelLogDrag) { return }
    $m = Get-PanelLogScroll
    Set-PanelLogOffset (($e.Y - $script:PanelLogDrag - 2) / [Math]::Max(1, $m.track - $m.thumb) * $m.span)
})
$logBar.Add_MouseUp({ $script:PanelLogDrag = $null; $logBar.Invalidate() })
$logBar.Add_MouseWheel({ param($sender, $e)
    $receipts.TopIndex = [Math]::Max(0, [Math]::Min([Math]::Max(0, $receipts.Items.Count - 1), $receipts.TopIndex - [Math]::Sign($e.Delta) * 3))
    $script:PanelLogTop = $receipts.TopIndex
    $logBar.Invalidate()
})

$receipts.Add_MouseWheel({ param($sender, $e)
    try { [void]$receipts.BeginInvoke([Action]{ $script:PanelLogTop = $receipts.TopIndex; $logBar.Invalidate() }) } catch { $logBar.Invalidate() }
})
$receipts.Add_KeyUp({ $logBar.Invalidate() })

$logHost.Add_Resize({
    $receipts.SetBounds(0, 0, $logHost.ClientSize.Width - $script:PanelLogBarWidth + [Windows.Forms.SystemInformation]::VerticalScrollBarWidth, $logHost.ClientSize.Height)
    $logBar.SetBounds($logHost.ClientSize.Width - $script:PanelLogBarWidth, 0, $script:PanelLogBarWidth, $logHost.ClientSize.Height)
    $logBar.Invalidate()
})
$logHost.Controls.Add($receipts)
$logHost.Controls.Add($logBar)
$logBar.BringToFront()
Add-PanelCell $logCard $logHost

$logMin = Get-PanelPx 112
$logCard.AutoSize = $false
foreach ($style in $leftCol.RowStyles[$leftCol.GetRow($logCard)], $logCard.RowStyles[$logCard.GetRow($logHost)]) { $style.SizeType = 'Percent'; $style.Height = 100 }

$trade = Add-PanelCard $rightCol
[void](Add-PanelTitle $trade '01' 'Order')
$row = Add-PanelRow $trade 8
$row.Controls.Add((New-PanelLabel 'Shares' 10.5))
$quantity = New-PanelInput 'Shares' 64 '10' 14
$quantity.Add_Leave({ Save-PanelPrefs })

$qtyMask = New-Object Windows.Forms.Label
$qtyMask.Text = '*'
$qtyMask.Dock = 'Fill'
$qtyMask.TextAlign = 'MiddleRight'
$qtyMask.Font = $quantity.Font
$qtyMask.BackColor = $theme.input
$qtyMask.ForeColor = $theme.text
$qtyMask.Cursor = [Windows.Forms.Cursors]::IBeam
$qtyMask.Visible = $false
$qtyMask.Add_Click({ $qtyMask.Visible = $false; [void]$quantity.Focus() })
$quantity.Controls.Add($qtyMask)
$quantity.Add_GotFocus({ $qtyMask.Visible = $false })
$quantity.Add_LostFocus({ $qtyMask.Visible = [bool]$state.privacy })
$row.Controls.Add($quantity)
foreach ($preset in 10, 20, 50, 100) {
    $quick = New-PanelButton "$preset" 'outline' { if ($state.maxQty) { Set-PanelMaxMode $false }; $quantity.Text = $this.Text; Save-PanelPrefs } 48 34
    $quick.Font = New-PanelFont 12 -Family $numberBold
    $quick.Padding = [Windows.Forms.Padding]::new(0)
    $quick.Margin = [Windows.Forms.Padding]::new(0, 4, 6, 4)
    $row.Controls.Add($quick)
}

$state.maxQty = $false
$state.maxOpenedMore = $false
function Set-PanelMaxMode([bool]$On) {
    $state.maxQty = $On

    $open = if ($On) { $true } elseif ($state.maxOpenedMore) { $false } else { $null }
    if ($null -ne $open -and $null -ne $moreRow -and (Test-PanelShown $moreRow) -ne $open) {
        $state.maxOpenedMore = $open
        try { $moreRow.Visible = $open; $moreNote.Visible = $open; $moreToggle.Invalidate(); Set-PanelFit } catch { }
    } elseif (!$On) { $state.maxOpenedMore = $false }
    try { Update-PanelView } catch { }
}
$maxButton = New-PanelButton 'Max' 'segment' { Set-PanelMaxMode (!$state.maxQty) } 52 34
$maxButton.AccessibleName = 'Buy the most with available funds (Max)'
$maxButton.Font = New-PanelFont 12 -Family $numberBold
$maxButton.Padding = [Windows.Forms.Padding]::new(0)
$maxButton.Margin = [Windows.Forms.Padding]::new(0, 4, 0, 4)
$row.Controls.Add($maxButton)

$qtyMax = New-Object Windows.Forms.Label
$qtyMax.AccessibleName = 'Max shares'
$qtyMax.Text = '—'
$qtyMax.Dock = 'Fill'
$qtyMax.TextAlign = 'MiddleRight'
$qtyMax.Font = $quantity.Font
$qtyMax.BackColor = $theme.input
$qtyMax.ForeColor = $theme.text
$qtyMax.Cursor = [Windows.Forms.Cursors]::IBeam
$qtyMax.Visible = $false
$qtyMax.Add_Click({ Set-PanelMaxMode $false; [void]$quantity.Focus() })
$quantity.Controls.Add($qtyMax)
$quantity.Add_GotFocus({ if ($state.maxQty) { Set-PanelMaxMode $false } })

$maxRow = Add-PanelRow $trade 0
$maxNote = New-PanelLabel '' 9
$maxNote.AccessibleName = 'Max note'
$maxNote.Margin = [Windows.Forms.Padding]::new(0, 2, 0, 2)
$maxRow.Controls.Add($maxNote)
$maxRow.Visible = $false
$actions = New-PanelGrid 2
$actions.RowCount = 1
$actions.Dock = 'Fill'
$actions.AutoSize = $true
$actions.Margin = [Windows.Forms.Padding]::new(0, 12, 0, 4)
[void]$actions.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Percent', 50))
[void]$actions.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Percent', 50))
$buy = New-PanelButton 'Buy' 'buy' { Invoke-PanelUi { Send-PanelIntent 'buy-one' } } 0 84
$close = New-PanelButton 'Sell all' 'sell' { Invoke-PanelUi { Send-PanelIntent 'close-all' } } 0 84
foreach ($big in $buy, $close) { $big.Dock = 'Fill'; $big.AutoSize = $false; $big.Font = New-PanelFont 15 -Bold }
$buy.Margin = [Windows.Forms.Padding]::new(0, 0, 6, 0)
$close.Margin = [Windows.Forms.Padding]::new(6, 0, 0, 0)
$actions.Controls.Add($buy, 0, 0)
$actions.Controls.Add($close, 1, 0)
Add-PanelCell $trade $actions
$row = Add-PanelRow $trade 8
$stopLabel = New-PanelLabel 'Auto stop' 10.5
$stopLabel.Margin = [Windows.Forms.Padding]::new(0, 10, 6, 4)
$row.Controls.Add($stopLabel)

$stopKind = @{ SelectedIndex = 0 }
$script:PanelStopBits = @(0, 1, 2, 4)
$stopButtons = @(foreach ($choice in 'None', 'Price', '3m low', '5m low') {
    $segment = New-PanelButton $choice 'segment' {
        $bit = $script:PanelStopBits[[array]::IndexOf($stopButtons, $this)]
        $next = if ($bit -eq 0) { 0 } else { $stopKind.SelectedIndex -bxor $bit }
        if ($bit -eq 2 -and ($next -band 2)) { $next = $next -band -bnot 4 }
        if ($bit -eq 4 -and ($next -band 4)) { $next = $next -band -bnot 2 }
        $stopKind.SelectedIndex = $next
        Save-PanelPrefs
        Invoke-PanelUi { }
    } 0 34
    $segment.Font = New-PanelFont 10
    $segment.Padding = [Windows.Forms.Padding]::new(4, 0, 4, 0)
    $segment.Margin = [Windows.Forms.Padding]::new(0, 4, 0, 4)
    $row.Controls.Add($segment)
    $segment
})
$stopPrice = New-PanelInput 'Stop price after buying' 48
$stopPrice.Margin = [Windows.Forms.Padding]::new(14, 10, 12, 8)
$row.Controls.Add($stopPrice)

$rules = Add-PanelCard $rightCol
[void](Add-PanelTitle $rules '02' 'Stops')
$row = Add-PanelRow $rules 8
$priceStop = New-PanelButton 'Price stop' 'outline' { Invoke-PanelUi { Send-PanelIntent 'stop-one' } } 152 34
$row.Controls.Add($priceStop)
$row.Controls.Add((New-PanelLabel 'Below' 10.5))
$threshold = New-PanelInput 'Stop price' 76
$row.Controls.Add($threshold)
$lowerRow = Add-PanelRow $rules 2
$lower = New-PanelButton '3-min low stop' 'outline' { Invoke-PanelUi { Send-PanelIntent 'lower-low' } } 152 34
$lower.AccessibleDescription = 'Sells the whole position when the price breaks below the latest confirmed 3-minute swing low; no price needed.'
$lowerRow.Controls.Add($lower)
$lowerInfo = New-PanelLabel '' 10.5
$lowerInfo.MaximumSize = [Drawing.Size]::new(300, 0)
$lowerRow.Controls.Add($lowerInfo)

$lowerRow5 = Add-PanelRow $rules 2
$lower5 = New-PanelButton '5-min low stop' 'outline' { Invoke-PanelUi { Send-PanelIntent 'lower-low-5' } } 152 34
$lower5.AccessibleDescription = 'Sells the whole position when the price breaks below the latest confirmed 5-minute swing low (with a buffer underneath); no price needed.'
$lowerRow5.Controls.Add($lower5)
$lowerInfo5 = New-PanelLabel '' 10.5
$lowerInfo5.MaximumSize = [Drawing.Size]::new(300, 0)
$lowerRow5.Controls.Add($lowerInfo5)
$trailRow = Add-PanelRow $rules 2
$trailPercent = New-PanelInput 'Trail %' 65
$trailSet = New-PanelButton 'Set / edit trail' 'outline' { Invoke-PanelUi { Send-PanelIntent 'trailing-stop' } } 136 34
$trailRow.Controls.Add($trailPercent)
$trailRow.Controls.Add($trailSet)
$trailInfo = New-PanelLabel '' 9
$trailInfo.MaximumSize = [Drawing.Size]::new(300,0)
$trailStatusRow = Add-PanelRow $rules 0
$trailStatusRow.Controls.Add($trailInfo)
$trailSet.AccessibleDescription = 'Editing keeps the recorded high; it is judged at the next bar close. Cancelling the rule cancels the price, low and trailing stops together.'

$choices = New-PanelGrid 2
$choices.Dock = 'Fill'; $choices.AutoSize = $true; $choices.AutoSizeMode = 'GrowAndShrink'; $choices.BackColor = $theme.card
$choices.Margin = [Windows.Forms.Padding]::new(0, 8, 0, 0)
[void]$choices.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('AutoSize'))
[void]$choices.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Percent', 100))
Add-PanelCell $rules $choices
function Add-PanelChoice([string]$Label, [string[]]$Names, [scriptblock]$Click, $Info) {
    $at = $choices.RowCount
    $name = New-PanelLabel $Label 10.5
    $name.Anchor = 'Left'
    $name.Margin = [Windows.Forms.Padding]::new(0, 4, 14, 4)
    $choices.Controls.Add($name, 0, $at)
    $bar = New-PanelGrid $Names.Count
    $bar.Dock = 'Fill'; $bar.Height = 30; $bar.BackColor = $theme.card
    $bar.Margin = [Windows.Forms.Padding]::new(0, 4, 0, 4)
    [void]$bar.RowStyles.Add([Windows.Forms.RowStyle]::new('Percent', 100)); $bar.RowCount = 1
    $made = @(for ($i = 0; $i -lt $Names.Count; $i++) {
        $segment = New-PanelButton $Names[$i] 'segment' $Click 0 30
        $segment.AutoSize = $false; $segment.MinimumSize = [Drawing.Size]::Empty; $segment.Dock = 'Fill'
        $segment.Font = New-PanelFont 10
        $segment.Padding = [Windows.Forms.Padding]::new(0); $segment.Margin = [Windows.Forms.Padding]::new(0)

        [void]$bar.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Percent', [single]([Windows.Forms.TextRenderer]::MeasureText($Names[$i], $segment.Font).Width + 14)))
        $bar.Controls.Add($segment, $i, 0)
        $segment
    })
    $choices.Controls.Add($bar, 1, $at)
    [void]$choices.RowStyles.Add([Windows.Forms.RowStyle]::new('AutoSize'))
    $choices.RowCount = $at + 1
    if ($null -ne $Info) {
        $Info.Margin = [Windows.Forms.Padding]::new(0, 0, 0, 6)
        $choices.Controls.Add($Info, 1, $at + 1)
        [void]$choices.RowStyles.Add([Windows.Forms.RowStyle]::new('AutoSize'))
        $choices.RowCount = $at + 2
    }
    , $made
}

$bufferButtons = Add-PanelChoice 'Low stop' @('ATR buffer', 'At the low') {
    $want = if ([array]::IndexOf($bufferButtons, $this) -eq 1) { 'none' } else { 'atr' }
    Invoke-PanelUi { Set-PanelLowBuffer $want }
} $null
$bufferButtons[0].AccessibleDescription = 'The low-stop level sits 0.5×ATR(14) below the low: a quick dip under the low that recovers does not sell; only a real break of the stop level does.'
$bufferButtons[1].AccessibleDescription = 'The low-stop level is the low itself (old algorithm): breaking the low sells.'

$script:PanelSourceKeys = @('auto', 'tradingview', 'opend', 'schwab', 'trades')
$sourceInfo = New-PanelLabel '' 9 -Color $theme.dim
$sourceButtons = Add-PanelChoice 'Candles' @('Auto', 'TV', 'OpenD', 'Schwab', 'Trades') {
    $want = $script:PanelSourceKeys[[array]::IndexOf($sourceButtons, $this)]
    Invoke-PanelUi { Send-PanelBarSource $want }
} $sourceInfo
$sourceButtons[3].AccessibleName = 'Schwab bars'; $sourceButtons[4].AccessibleName = 'Schwab trades'

$script:PanelRouteKeys = @('auto', 'web')
$routeInfo = New-PanelLabel '' 9 -Color $theme.dim
$routeButtons = Add-PanelChoice 'Order route' @('Auto', 'Web') {
    $want = $script:PanelRouteKeys[[array]::IndexOf($routeButtons, $this)]
    Invoke-PanelUi { Send-PanelOrderRoute $want }
} $routeInfo
$rulesRule = New-Object Windows.Forms.Panel
$rulesRule.Height = 1; $rulesRule.Dock = 'Fill'; $rulesRule.BackColor = $theme.edge; $rulesRule.Margin = [Windows.Forms.Padding]::new(0, 12, 0, 8)
Add-PanelCell $rules $rulesRule
$rulesRule.BackColor = $theme.edge
$breakoutHead = Add-PanelRow $rules 0
$spacer = New-PanelLabel 'Breakout buy' 11 -Bold -Color $theme.title
$spacer.Margin = [Windows.Forms.Padding]::new(0, 0, 10, 0)
$breakoutHead.Controls.Add($spacer)
$breakoutHint = New-PanelLabel '' 9
$breakoutHint.Margin = [Windows.Forms.Padding]::new(0, 3, 0, 0)
$breakoutHead.Controls.Add($breakoutHint)
$row = Add-PanelRow $rules 4
$breakout = New-PanelButton 'Breakout buy' 'outline' { Invoke-PanelUi { Send-PanelIntent 'breakout-one' } } 136 34
$row.Controls.Add($breakout)
$row.Controls.Add((New-PanelLabel 'Above' 10.5))
$breakoutThreshold = New-PanelInput 'Breakout price' 76
$row.Controls.Add($breakoutThreshold)

$rules.AutoSize = $false
$rightCol.RowStyles[$rightCol.GetRow($rules)].SizeType = 'Percent'; $rightCol.RowStyles[$rightCol.GetRow($rules)].Height = 100

$more = New-PanelGrid 2
$more.Dock = 'Fill'
$more.AutoSize = $true
$more.AutoSizeMode = 'GrowAndShrink'
$more.BackColor = $theme.bg
$more.Padding = [Windows.Forms.Padding]::new(18, 8, 18, 10)
[void]$more.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Percent', 100))
[void]$more.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('AutoSize'))
Set-PanelSmooth $more
$more.Add_Paint({ param($sender, $paint) Set-PanelLine $paint.Graphics $theme.edge 0 0 $sender.Width 0 })
$shell.Controls.Add($more, 0, 2); $shell.RowCount = 3; [void]$shell.RowStyles.Add([Windows.Forms.RowStyle]::new('AutoSize'))
$row = New-Object Windows.Forms.FlowLayoutPanel
$row.AutoSize = $true; $row.AutoSizeMode = 'GrowAndShrink'; $row.WrapContents = $false; $row.Margin = [Windows.Forms.Padding]::new(0)
$moreToggle = New-PanelButton 'More' 'outline' { $moreRow.Visible = !$moreRow.Visible; $moreNote.Visible = $moreRow.Visible; $moreToggle.Invalidate(); Set-PanelFit } 0 30
$row.Controls.Add($moreToggle)
$restart = New-PanelButton 'Restart' 'outline' { Invoke-PanelUi { Start-PanelLaunch 'probe' } } 0 30
$row.Controls.Add($restart)
$repair = New-PanelButton 'Repair' 'outline' { Invoke-PanelUi { Start-PanelRepair $false } } 0 30
$repair.AccessibleDescription = 'Checks and repairs the trading page, TradingView chart and market-data bridge. Places no orders and does not cancel active rules.'
$row.Controls.Add($repair)
foreach ($small in $moreToggle, $restart, $repair) { $small.Font = New-PanelFont 9.5 }
$script:PanelChevron = $moreToggle
$moreToggle.Padding = [Windows.Forms.Padding]::new(14, 0, 26, 0)
$more.Controls.Add($row, 0, 0)
$sessionInfo = New-PanelLabel '' 9.5 -Family $fontName
$sessionInfo.Anchor = 'Right'
$sessionInfo.Margin = [Windows.Forms.Padding]::new(12, 0, 0, 0)
$more.Controls.Add($sessionInfo, 1, 0)
$more.RowCount = 1; [void]$more.RowStyles.Add([Windows.Forms.RowStyle]::new('AutoSize'))
$moreRow = Add-PanelRow (New-PanelGrid) 8
$moreRow.Parent.Controls.Remove($moreRow)
$more.Controls.Add($moreRow, 0, 1); $more.SetColumnSpan($moreRow, 2); $more.RowCount = 2; [void]$more.RowStyles.Add([Windows.Forms.RowStyle]::new('AutoSize'))
$moreRow.BackColor = $theme.bg
$moreRow.Controls.Add((New-PanelLabel 'Limit protection'))
$limit = New-PanelInput 'Limit protection' 76
$moreRow.Controls.Add($limit)

$limit.Add_TextChanged({ if ($state.maxQty) { try { Update-PanelView } catch { } } })
$moreRow.Controls.Add((New-PanelLabel 'Watch for only'))
$minutes = New-PanelInput 'Minutes to watch the rule' 52
$moreRow.Controls.Add($minutes)
$moreRow.Controls.Add((New-PanelLabel 'min'))
$moreNote = New-PanelLabel 'In regular hours (per the Schwab trading calendar, including half days and holidays) buys, sells and stops use market orders; at other times they use limit orders. If the broker rejects a market order it is resent as a limit order. Both fields here are optional. Limit protection: the highest buy price / lowest sell price for the next order; when filled in, that order becomes a limit order and is not sent if the broker''s price is outside it (cleared after one use). When Max is on this field is required and is the Max order price (the order rests at this price and does not chase). Minutes: leave blank to watch until the session ends.' 9
$moreNote.Margin = [Windows.Forms.Padding]::new(0, 4, 0, 2)
$more.Controls.Add($moreNote, 0, 2); $more.SetColumnSpan($moreNote, 2); $more.RowCount = 3; [void]$more.RowStyles.Add([Windows.Forms.RowStyle]::new('AutoSize'))
$moreRow.Visible = $false
$moreNote.Visible = $false

$form.Scale([Drawing.SizeF]::new($script:PanelZoom, $script:PanelZoom))
$form.ClientSize = [Drawing.Size]::new((Get-PanelPx 1280), (Get-PanelPx 800))

$script:PanelLogTimes = [Collections.Generic.List[DateTime]]::new()
function Add-PanelLog([string]$Text, $At = $null) {
    if (!$Text) { return }

    $when = Get-Date
    try {
        if ($At -is [DateTime]) { $when = if ($At.Kind -eq 'Utc') { $At.ToLocalTime() } else { $At } }
        elseif ($At -is [ValueType]) { $when = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$At).LocalDateTime }
        elseif ($At) { $when = [DateTimeOffset]::Parse([string]$At, [Globalization.CultureInfo]::InvariantCulture).LocalDateTime }
    } catch { $when = Get-Date }

    $times = $script:PanelLogTimes
    if ($times.Count -ne $receipts.Items.Count) { $times.Clear(); foreach ($item in @($receipts.Items)) { $times.Add([DateTime]::MinValue) } }
    $top = $receipts.TopIndex
    $at = 0
    while ($at -lt $times.Count -and $times[$at] -gt $when) { $at++ }
    $receipts.Items.Insert($at, "$($when.ToString('HH:mm:ss'))  $Text"); $times.Insert($at, $when)
    if ($receipts.Items.Count -gt 300) { $receipts.Items.RemoveAt($receipts.Items.Count - 1); $times.RemoveAt($times.Count - 1) }
    if ($top -gt 0 -and $at -le $top) { $receipts.TopIndex = [Math]::Min($receipts.Items.Count - 1, $top + 1) } elseif ($top -gt 0) { $receipts.TopIndex = $top } else { $receipts.TopIndex = 0 }
    $script:PanelLogTop = $receipts.TopIndex
    $logBar.Invalidate()
}
function Save-PanelPrefs {
    if ($CheckLayout -or $script:PanelLoadingPrefs) { return }
    try { $null = Save-PanelSettings $settingsPath $symbol.Text $quantity.Text $topmost.Checked $state.other $state.lowBuffer ([int]$state.chart.minutes) $privacy.Checked ([int]$stopKind.SelectedIndex) } catch { }
}
function Clear-PanelBinding {
    if ($null -ne $script:PanelStopDrag) { $script:PanelStopDragDone = $script:PanelStopDrag.moved; $script:PanelStopDrag = $null }
    $state.binding = $null; $state.pending.Clear(); $state.offset = 0L; $state.endpoint = ''; $state.log = ''; $state.unknown = $false; $state.status = $null; $state.readFailSince = $null; $state.restarting = $null
    $limit.Clear()
}

function Set-PanelDeliveryLock([string]$Sid, [string]$Text) {
    if ($state.blockedBy.ContainsKey($Sid) -and $state.blockedBy[$Sid].kind -ceq 'reconcile') { return }
    $state.blocked[$Sid] = $Text; $state.blockedBy[$Sid] = @{ kind = 'delivery' }
}
function Clear-PanelDeliveryLock([string]$Sid) {
    if ($state.blockedBy.ContainsKey($Sid) -and $state.blockedBy[$Sid].kind -ceq 'reconcile') { return }
    if (@($state.pending.Values | Where-Object { $_.phase -ceq 'unknown' }).Count) { return }
    $state.blocked.Remove($Sid); $state.blockedBy.Remove($Sid)
}
function Get-PanelEventMs($Event) {
    try { if ($Event.loggedAt) { return [DateTimeOffset]::Parse([string]$Event.loggedAt, [Globalization.CultureInfo]::InvariantCulture).ToUnixTimeMilliseconds() } } catch { }
    [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
}
function Get-PanelActive { @($state.pending.Values | Where-Object { $_.phase -cne 'chained' }) }
function Publish-PanelStatus([string]$Status) {
    if (!$state.statusPath) { return }
    $binding = $state.binding
    $payload = [ordered]@{ panelPid = $PID; status = $Status; symbol = $binding.symbol; channel = $(if ($state.endpoint) { $state.endpoint } else { $state.channel }); sessionId = $binding.sessionId; residentPid = $binding.pid }
    $key = $payload | ConvertTo-Json -Compress
    if ($key -ceq $state.lastStatus) { return }
    $payload.observedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    try { Write-PanelJson $state.statusPath ($payload | ConvertTo-Json -Compress); $state.lastStatus = $key } catch { }
}
function Update-PanelView {
    Set-PanelToggleWidth

    if ($receipts.TopIndex -ne $script:PanelLogTop) { $script:PanelLogTop = $receipts.TopIndex; $logBar.Invalidate() }
    $binding = $state.binding; $status = $state.status
    $tr = if($status -and $status.rule) { $status.rule.trailing } else { $null }
    Set-PanelText $trailInfo $(if($state.status.stopSaveError) { $state.status.stopSaveError } elseif($tr -and $tr.feedError) { 'The stop is not working' } elseif($tr) { if($null -eq $tr.high) { 'Waiting for the first candle to close' } else { "$($tr.percent)% · high $(Format-PanelPrice $tr.high) · stop $(Format-PanelPrice $tr.level) · gap $(Format-PanelPrice ($tr.lastClose-$tr.level))" } } else { '' })
    $trailInfo.ForeColor = if($state.status.stopSaveError -or ($tr -and $tr.feedError)) { [Drawing.Color]::Red } else { $theme.dim }
    $authorized = Test-PanelLiveBinding $binding
    $locked = ($null -ne $binding -and $state.blocked.ContainsKey($binding.sessionId)) -or ($null -ne $status -and $status.reconcile -eq $true)
    $working = $null -ne $state.task
    $launching = $null -ne $state.launch
    $typed = $symbol.Text.Trim().ToUpperInvariant()
    $sameSymbol = $null -ne $binding -and $binding.symbol -ceq $typed

    $away = $null -ne $status -and [string]$status.page -match 'wrong tab/symbol'
    $narrow = $null -ne $status -and [string]$status.page -match 'narrow layout'

    $viaApi = $null -ne $status -and [string]$status.orderRoute -ceq 'api'
    $pageOk = $null -eq $status -or $status.page -ceq 'ok' -or $away -or $narrow -or $viaApi

    $loggedOut = $null -ne $status -and (Test-PanelLoggedOut $status.page)

    $orders = if ($null -ne $status -and $null -ne $status.working) { [int]$status.working } else { 0 }
    $position = if ($null -ne $status -and $null -ne $status.positionQuantity) { [long]$status.positionQuantity } else { $null }
    $hasPosition = $null -eq $position -or $position -gt 0
    $active = @(Get-PanelActive)
    $watchers = @($active | Where-Object { $_.phase -ceq 'received' -and $_.action -in $watcherActions })
    $idle = $active.Count -eq 0
    $restartingNow = $null -ne $state.restarting
    $ready = $authorized -and !$locked -and !$state.unknown -and !$restartingNow -and $sameSymbol -and !$loggedOut -and !$working -and !$launching

    $adding = $active.Count -eq 1 -and @($watchers | Where-Object { $_.action -cin 'stop-one', 'trailing-stop', 'lower-low' }).Count -eq 1
    $state.adding = $adding
    $buy.Enabled = $ready -and ($idle -or $adding) -and $orders -eq 0
    $breakout.Enabled = $ready -and $idle -and $orders -eq 0
    $close.Enabled = $ready -and $hasPosition -and $orders -eq 0 -and ($idle -or ($active.Count -eq 1 -and $watchers.Count -eq 1))

    $waitingStop = if ($adding) { @($watchers | Where-Object { $_.action -cin 'stop-one', 'trailing-stop', 'lower-low' })[0] }
    $together = $null -ne $waitingStop -and (Test-PanelStopsTogether $binding)
    $priceStop.Enabled = $ready -and $hasPosition -and $orders -eq 0 -and ($idle -or $together)
    $trailSet.Enabled = $priceStop.Enabled
    Set-PanelText $priceStop $(if (!$together) { 'Price stop' } elseif ($null -ne $waitingStop.threshold) { 'Change stop' } else { 'Add price stop' })
    $addLower = $together -and $waitingStop.action -cin 'stop-one','trailing-stop'

    $waitMin = if ($null -ne $waitingStop -and $waitingStop.action -ceq 'lower-low') { if ([int]$waitingStop.minutes -eq 5) { 5 } else { 3 } } else { 0 }
    Set-PanelText $lower $(if ($addLower) { 'Add 3-min low' } elseif ($waitMin -eq 5) { 'Switch to 3-min' } else { '3-min low stop' })
    Set-PanelText $lower5 $(if ($addLower) { 'Add 5-min low' } elseif ($waitMin -eq 3) { 'Switch to 5-min' } else { '5-min low stop' })

    $selfHeal = $null -ne $binding -and $binding.pageRepair -eq $true
    $chartOk = $null -eq $status -or $status.chart -ne $false -or $selfHeal
    $lower.Enabled = $priceStop.Enabled -and ($idle -or $addLower -or $waitMin -eq 5) -and $chartOk
    $lower5.Enabled = $priceStop.Enabled -and ($idle -or $addLower -or $waitMin -eq 3) -and $chartOk -and (Test-PanelFiveMinute $binding)

    $shownBuffer = Get-PanelShownBuffer
    $bufferNew = Test-PanelLowBuffer $binding
    for ($i = 0; $i -lt $bufferButtons.Count; $i++) {
        $shade = if (($i -eq 1) -eq ($shownBuffer -ceq 'none')) { $theme.signal } else { $theme.ghost }
        if ($bufferButtons[$i].Tag -ne $shade) { $bufferButtons[$i].Tag = $shade; $bufferButtons[$i].BackColor = $shade }
    }
    $bufferButtons[1].Enabled = $bufferNew -or $shownBuffer -ceq 'none'

    $sourceNew = Test-PanelBarSources $binding
    $preferredSource = if ($null -ne $status -and $status.barPreferred) { [string]$status.barPreferred } else { 'auto' }
    for ($i = 0; $i -lt $sourceButtons.Count; $i++) {
        $shade = if ($sourceNew -and $script:PanelSourceKeys[$i] -ceq $preferredSource) { $theme.signal } else { $theme.ghost }
        if ($sourceButtons[$i].Tag -ne $shade) { $sourceButtons[$i].Tag = $shade; $sourceButtons[$i].BackColor = $shade }
        $sourceButtons[$i].Enabled = $sourceNew -and $null -eq $state.task
    }
    Set-PanelText $sourceInfo $(if ($null -eq $status) { '' }
        elseif (!$sourceNew) { '' }
        elseif ($status.chart -eq $false) { "No source can provide candles: $([string]$status.barProblem)" }
        elseif ($status.barFellBack -ne $true -and !$status.barSkipped) { '' }
        else {
            $lastBar = if ($status.barLastAt) { ", latest bar $([DateTimeOffset]::FromUnixTimeMilliseconds([long]$status.barLastAt).ToLocalTime().ToString('HH:mm'))" } else { '' }
            $fell = if ($status.barFellBack -eq $true) { " ($(Get-PanelSourceName $preferredSource) is unavailable right now, switched automatically)" } elseif ($status.barSkipped) { " ($([string]$status.barSkipped))" } else { '' }
            "Using $(Get-PanelSourceName ([string]$status.barSource))$fell$lastBar"
        })
    $sourceInfo.ForeColor = if ($null -ne $status -and ($status.chart -eq $false -or $status.barFellBack -eq $true -or $status.barSkipped)) { $theme.amber } else { $theme.dim }

    $routeNew = Test-PanelOrderRoutes $binding
    $preferredRoute = if ($null -ne $status -and $status.orderRoutePreferred) { [string]$status.orderRoutePreferred } else { 'auto' }
    for ($i = 0; $i -lt $routeButtons.Count; $i++) {
        $shade = if ($routeNew -and $script:PanelRouteKeys[$i] -ceq $preferredRoute) { $theme.signal } else { $theme.ghost }
        if ($routeButtons[$i].Tag -ne $shade) { $routeButtons[$i].Tag = $shade; $routeButtons[$i].BackColor = $shade }
        $routeButtons[$i].Enabled = $routeNew -and $null -eq $state.task
    }
    Set-PanelText $routeInfo $(if ($null -eq $status) { '' }
        elseif ($routeNew -and $status.orderRouteProblem) { "The Schwab API did not go through ($([string]$status.orderRouteProblem)); trying again in 3 minutes" }
        else { '' })
    $routeInfo.ForeColor = if ($null -ne $status -and $status.orderRouteProblem) { $theme.amber } else { $theme.dim }
    $repair.Enabled = $null -eq $state.repair
    Set-PanelText $repair $(if ($null -ne $state.repair) { 'Repairing…' } else { 'Repair' })
    $cancel.Enabled = $ready -and $active.Count -eq 1 -and $watchers.Count -eq 1
    $cancel.Visible = $watchers.Count -gt 0
    $symbol.Enabled = !$working -and !$launching
    $other = if ($sameSymbol) { Get-PanelOtherSymbol $typed $state.other } else { '' }

    Set-PanelText $script:switch $(if ($other) { $other } else { 'Switch' })
    $wantFont = if ($other) { $script:PanelSymbolFont } else { $script:PanelSwitchFont }
    if ($script:switch.Font -ne $wantFont) { $script:switch.Font = $wantFont }
    $script:switch.Enabled = ($symbol.Enabled -or (!$working -and (Test-PanelViewTarget $other))) -and ($null -eq $binding -or !$sameSymbol -or [bool]$other)

    if ($sameSymbol -and ([datetime]::UtcNow - $script:PanelRecentAt).TotalSeconds -ge 10) { $script:PanelRecentAt = [datetime]::UtcNow; $script:PanelRecent = @(Get-PanelRecentSymbols (Join-Path $root 'output/price_alert/recent-symbols.json') $typed $other $recentButtons.Count) }
    for ($i = 0; $i -lt $recentButtons.Count; $i++) {
        $want = if ($sameSymbol -and $i -lt @($script:PanelRecent).Count) { [string]@($script:PanelRecent)[$i] } else { '' }
        if ($recentButtons[$i].Text -cne $want) { $recentButtons[$i].Text = $want }
        $recentButtons[$i].Visible = [bool]$want
        $recentButtons[$i].Enabled = $symbol.Enabled -or (!$working -and (Test-PanelViewTarget $want))
    }

    for ($i = $recentButtons.Count - 1; $i -ge 0; $i--) {
        if (!(Test-PanelShown $recentButtons[$i])) { continue }
        $room = $top.GetColumnWidths()[0] - $symbolRow.Margin.Horizontal - $stack.Left - $stack.Margin.Horizontal
        if ($room -gt 0 -and (Get-PanelSwitchRowWidth) -gt $room) { $recentButtons[$i].Visible = $false }
    }
    $restart.Enabled = $symbol.Enabled
    $stopPrice.Visible = [bool]($stopKind.SelectedIndex -band 1)
    for ($i = 0; $i -lt $stopButtons.Count; $i++) {
        $shade = if ($(if ($i -eq 0) { $stopKind.SelectedIndex -eq 0 } else { [bool]($stopKind.SelectedIndex -band $script:PanelStopBits[$i]) })) { $theme.signal } else { $theme.ghost }
        if ($stopButtons[$i].Tag -ne $shade) { $stopButtons[$i].Tag = $shade; $stopButtons[$i].BackColor = $shade }
    }

    Set-PanelText $stopLabel $(if ($adding) { '' } else { 'Auto stop' })
    foreach ($segment in $stopButtons) { $segment.Visible = !$adding }
    if ($adding) { $stopPrice.Visible = $false }
    $quantityText = if ($quantity.Text.Trim() -match '^[0-9]+$') { " $($quantity.Text.Trim()) shares" } else { '' }

    $maxOn = [bool]$state.maxQty
    $maxShade = if ($maxOn) { $theme.signal } else { $theme.ghost }
    if ($maxButton.Tag -ne $maxShade) { $maxButton.Tag = $maxShade; $maxButton.BackColor = $maxShade; $maxButton.Invalidate() }
    if ((Test-PanelShown $qtyMax) -ne $maxOn) { $qtyMax.Visible = $maxOn; if ($maxOn) { $qtyMax.BringToFront() } }
    if ((Test-PanelShown $maxRow) -ne $maxOn) {
        $maxRow.Visible = $maxOn
        $maxStyle = $trade.RowStyles[$trade.GetRow($maxRow)]
        $maxStyle.SizeType = if ($maxOn) { 'AutoSize' } else { 'Absolute' }
        if (!$maxOn) { $maxStyle.Height = 0 }
        $trade.PerformLayout()
    }
    if ($maxOn) {
        $maxInfo = Get-PanelMaxBuy $binding $status $limit.Text
        $maxShown = if ($null -eq $maxInfo.quantity) { '—' } elseif ($state.privacy) { '*' } else { [string]$maxInfo.quantity }
        if ($qtyMax.Text -cne $maxShown) { $qtyMax.Text = $maxShown }
        $quantityText = if ($null -ne $maxInfo.quantity) { " $($maxInfo.quantity) shares" } else { '' }
        $room = $trade.ClientSize.Width - $trade.Padding.Horizontal - (Get-PanelPx 8)
        if ($room -gt 60 -and $maxNote.MaximumSize.Width -ne $room) { $maxNote.MaximumSize = [Drawing.Size]::new($room, 0) }
        if ($null -ne $maxInfo.quantity) {
            Set-PanelText $maxNote "Max $($maxInfo.quantity) shares @ $(Format-PanelPrice $maxInfo.price)"
            if ($maxNote.ForeColor -ne $theme.muted) { $maxNote.ForeColor = $theme.muted }
        } else {
            Set-PanelText $maxNote "Max cannot place an order now: $($maxInfo.reason)"
            if ($maxNote.ForeColor -ne $theme.red) { $maxNote.ForeColor = $theme.red }
            if ($buy.Enabled) { $buy.Enabled = $false }
        }
    }
    Set-PanelText $buy "$(if ($adding) { 'Add' } else { 'Buy' })$quantityText"
    Set-PanelText $close $(if ($null -ne $position -and $position -gt 0) { "Sell all $position shares" } else { 'Sell all' })

    $light, $color, $note = if ($launching -and $state.launch.phase -cin 'switch', 'switching') { 'Switching', $theme.amber, "Switching to $($state.launch.symbol), usually about 3 seconds…" }
    elseif ($launching) { 'Starting', $theme.amber, "Preparing $($state.launch.symbol), usually 5–20 seconds…" }
    elseif ($null -eq $binding) { if ($working) { 'Connecting', $theme.amber, '' } else { 'Not ready', $theme.muted, $(if ($state.launchNote) { $state.launchNote } else { 'Click "Restart" below to try again.' }) } }
    elseif ($restartingNow) { 'Auto-restarting', $theme.amber, (Format-PanelRestartNote $state.restarting) }
    elseif ($state.unknown) { 'Disconnected', $theme.red, 'The backend executor exited and the earlier rules are no longer active. Restarting…' }
    elseif (!$authorized) { 'Session over', $theme.muted, 'This session is over (20:00 US Eastern). Click "Restart" below to start a new one.' }
    elseif ($locked) { 'Needs review', $theme.red, $(if ($state.blocked.ContainsKey($binding.sessionId)) { $state.blocked[$binding.sessionId] } else { 'The order was sent but its fill is not verified yet. The backend is re-reading orders and the position automatically and resumes once verified.' }) }
    elseif (!$sameSymbol) { "On $($binding.symbol)", $theme.amber, $(if ($typed -cmatch '^[A-Z]{1,5}$') { "Press Enter or click `"Switch`" to change to $typed." } else { '' }) }
    elseif ($loggedOut) { 'Logged out', $theme.red, "$(Convert-PanelReason ([string]$status.page))." }
    elseif (!$pageOk) { 'Page problem', $theme.amber, "Trading page now: $(Convert-PanelPageProblem ([string]$status.page)). The backend will fix it first when an order is placed." }
    elseif ($orders -gt 0) { 'Open orders', $theme.amber, "$($binding.symbol) still has $orders unfilled order(s) at the broker. Let them fill or cancel them on the broker page before placing a new order. (Orders on other symbols do not matter here.)" }
    elseif ($narrow) { 'Ready', $theme.green, "The trading page is squeezed into a narrow view (browser sidebar open or window too narrow): it is widened automatically when an order is placed or a stop triggers (the position cannot be read here meanwhile)." }
    elseif ($away) { 'Ready', $theme.green, "The trading page is currently on another view: when an order is placed or a stop triggers it is switched back to $($binding.symbol) automatically (the position cannot be read here meanwhile)." }
    else { 'Ready', $theme.green, '' }
    Set-PanelText $pill "● $light"
    if ($pill.ForeColor -ne $color) { $pill.ForeColor = $color }
    Set-PanelText $problem ([string]$note)
    $problem.ForeColor = if ($color -eq $theme.red) { $theme.red } else { $theme.amber }
    $problem.Visible = [bool]$note

    $others = @(foreach ($s in @($state.others)) { $t = Format-PanelOtherLine $s $privacy.Checked; if ($t) { $t } })
    Set-PanelText $otherLine ($others -join ' | ')
    $otherLine.Visible = $others.Count -gt 0

    if ($null -ne $status -and $null -ne $status.price) {
        Set-PanelText $priceLabel ([double]$status.price).ToString('0.00', $script:PanelCulture)
        $age = [int](([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - [long]$status.tradeTime) / 1000)
        $clock = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$status.tradeTime).ToLocalTime().ToString('HH:mm:ss')
        Set-PanelText $priceMeta $(if ($age -gt 30) { "Last trade $clock ($age s ago)" } else { "Trade $clock" })
    } else { Set-PanelText $priceLabel '—'; Set-PanelText $priceMeta $(if ($null -ne $binding -and !$launching) { 'No quote right now' } else { '' }) }
    Set-PanelText $positionLabel (Format-PanelPositionText $position $(if ($null -ne $status) { $status.positionStatus }))
    if ($null -ne $position) { $positionLabel.ForeColor = if ($position -gt 0) { $theme.text } else { $theme.muted } }
    $pnl = Format-PanelPnl $status $position
    Set-PanelText $pnlLabel $pnl.text
    $pnlColor = switch ($pnl.tone) { 'up' { $theme.green } 'down' { $theme.red } default { $theme.muted } }
    if ($pnlLabel.ForeColor -ne $pnlColor) { $pnlLabel.ForeColor = $pnlColor }

    $lowText = if ($null -eq $status) { '' }
    elseif ($status.chart -eq $false) { "No candles. Click `"Repair`" below to open the $($binding.symbol) chart in TradingView" }
    elseif ($null -eq $status.swingLow) { 'No usable low yet' }
    elseif ($null -ne $status.price -and [double]$status.price -lt [double]$status.swingLow) { "Reference low $(Format-PanelPrice $status.swingLow) · price is making new lows below it: the reference moves down after this 3-minute bar closes" }
    elseif ($shownBuffer -cne 'none' -and $null -ne $status.swingStop -and [double]$status.swingStop -ne [double]$status.swingLow) { "Low $(Format-PanelPrice $status.swingLow) · sell below $(Format-PanelPrice $status.swingStop)" }
    else { "Reference low $(Format-PanelPrice $status.swingLow) · sells below it" }
    Set-PanelText $lowerInfo $lowText
    $lowText5 = if ($null -eq $status) { '' }
    elseif (!(Test-PanelFiveMinute $binding)) { 'Old backend: available after "Restart"' }
    elseif ($status.chart -eq $false) { 'No candles' }
    elseif ($null -eq $status.swingLow5) { 'No 5-minute low yet (TradingView needs a 1-minute chart)' }
    elseif ($null -ne $status.price -and [double]$status.price -lt [double]$status.swingLow5) { "Low $(Format-PanelPrice $status.swingLow5) · price is below it: moves down after this 5-minute bar closes" }
    elseif ($shownBuffer -cne 'none' -and $null -ne $status.swingStop5 -and [double]$status.swingStop5 -ne [double]$status.swingLow5) { "Low $(Format-PanelPrice $status.swingLow5) · sell below $(Format-PanelPrice $status.swingStop5)" }
    else { "Low $(Format-PanelPrice $status.swingLow5) · sells below it" }
    Set-PanelText $lowerInfo5 $lowText5

    foreach ($op in $active) { if ($op.action -ceq 'lower-low' -and $op.phase -ceq 'received' -and $null -ne $status -and $null -ne $status.rule -and $status.rule.id -ceq $op.id -and $null -ne $status.rule.reference -and
        [int]$(if ($status.rule.minutes) { $status.rule.minutes } else { 3 }) -eq [int]$(if ($op.minutes) { $op.minutes } else { 3 }) -and
        $(if ([string]$status.rule.buffer -ceq 'none') { 'none' } else { 'atr' }) -ceq $(if ([string]$op.buffer -ceq 'none') { 'none' } else { 'atr' })) { $op.reference = $status.rule.reference } }

    $blind = @($watchers | Where-Object { $_.action -ceq 'lower-low' }).Count -gt 0 -and $null -ne $status -and $status.chart -eq $false
    $backup = @($watchers | Where-Object { $_.action -ceq 'lower-low' -and $null -ne $_.threshold })[0]
    $lines = @(foreach ($op in $active) { Format-PanelOperation $op $state.unknown })
    if ($status.rule.blockedReason) { $lines += [string]$status.rule.blockedReason }

    $ruleNotes = @(Get-PanelRuleNotes $(if ($null -ne $status) { $status.rule }) | Where-Object { !($blind -and $_.tone -ceq 'warn') })
    foreach ($ruleNote in $ruleNotes) { $lines += $ruleNote.text }
    $standby = @($ruleNotes | Where-Object { $_.tone -ceq 'idle' }).Count -gt 0
    $state.blind = $blind

    if ($blind) {
        $lowWatcher = @($watchers | Where-Object { $_.action -ceq 'lower-low' })[0]
        $lines += Format-PanelBlindLine ([string]$binding.symbol) $lowWatcher.minutes $(if ($null -ne $backup) { Format-PanelPrice $backup.threshold } else { '' }) $status.chartFix
    }
    Set-PanelText $activeText $(if ($lines.Count) { $lines -join "`r`n" } elseif ($null -ne $binding -and $ready) { 'No active instructions' } else { '—' })
    $activeText.ForeColor = if ($blind) { $theme.red } elseif ($standby) { $theme.muted } elseif ($watchers.Count -or $ruleNotes.Count) { $theme.amber } else { $theme.text }
    if ($blind -and $light -ceq 'Ready') { Set-PanelText $pill $(if ($null -ne $backup) { '● Low stop off' } else { '● Stop inactive' }); $pill.ForeColor = $theme.red }

    $word = $pill.Text -replace '^● ', ''
    Set-PanelText $statusWord $word
    $wordColor = if ($pill.ForeColor -eq $theme.green) { $theme.signal } else { $pill.ForeColor }
    if ($statusWord.ForeColor -ne $wordColor) { $statusWord.ForeColor = $wordColor }
    $wordSize = if ($word.Length -le 3) { 44 } elseif ($word.Length -le 4) { 38 } elseif ($word.Length -le 5) { 32 } else { 24 }
    $script:PanelWordSize = $wordSize
    Set-PanelTopFit

    Set-PanelText $countdown $(if ($null -ne $binding -and $authorized) {
        $span = [TimeSpan]::FromMilliseconds([Math]::Max(0L, [long]$binding.sessionEnd - [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()))
        '{0:00}:{1:00}:{2:00}' -f [int][Math]::Floor($span.TotalHours), $span.Minutes, $span.Seconds } else { '--:--:--' })
    $countdown.ForeColor = if ($null -ne $binding -and $authorized) { $theme.text } else { $theme.dim }
    Set-PanelText $priceCaption $(if ($null -ne $binding) { "Last price · $($binding.symbol)" } else { 'Last price' })

    $script:PanelStops = @(foreach ($op in $watchers) {
        if ($op.action -cin 'stop-one', 'trailing-stop', 'lower-low' -and $null -ne $op.threshold) { [double]$op.threshold }
        if ($op.action -ceq 'lower-low' -and $null -ne $op.reference) { [double]$op.reference }
    })

    $armedLow = @($watchers | Where-Object { $_.action -ceq 'lower-low' })[0]
    $armedMinutes = if ($null -ne $armedLow) { if ([int]$armedLow.minutes -eq 5) { 5 } else { 3 } } else { 0 }

    $armedStop = $null
    foreach ($op in $watchers) { if ($op.action -cin 'stop-one', 'lower-low' -and $null -ne $op.threshold) { $armedStop = [double]$op.threshold } }
    $sentStop = @($active | Where-Object { $_.phase -ceq 'delivery' -and $_.action -ceq 'stop-one' -and $null -ne $_.threshold })
    if ($sentStop.Count) { $armedStop = [double]$sentStop[-1].threshold }
    $script:PanelStopLine = if ($null -ne $position -and $position -gt 0 -and $null -ne $status -and $null -ne $status.price) {
        @{ price = $(if ($null -ne $armedStop) { $armedStop } else { [Math]::Round([double]$status.price * 0.99, 2) }); armed = $null -ne $armedStop }
    }
    $script:PanelLevels = @(
        foreach ($op in $watchers) { if ($op.action -ceq 'trailing-stop' -and $null -ne $op.threshold) { @{ price = [double]$op.threshold; from = $null } } }
        if ($null -ne $armedStop) { @{ price = $armedStop; from = $null; stop = $true; color = $theme.red } }
        elseif ($null -ne $script:PanelStopLine) { @{ price = $script:PanelStopLine.price; from = $null; stop = $true; handle = $true; color = $script:PanelStopFaint } }
        if ($null -ne $status -and $status.chart -ne $false) {
            foreach ($m in 3, 5) {
                $suffix = if ($m -eq 5) { '5' } else { '' }
                $stopAt = $status."swingStop$suffix"; if ($null -eq $stopAt -or $shownBuffer -ceq 'none') { $stopAt = $status."swingLow$suffix" }
                $from = $status."swingStart$suffix"

                if ($armedMinutes -eq $m -and $null -ne $armedLow.reference) { $stopAt = $armedLow.reference; if ($null -ne $armedLow.referenceStart) { $from = $armedLow.referenceStart } }
                if ($null -ne $stopAt -and $null -ne $from) { @{ price = [double]$stopAt; from = [long]$from; minutes = $m; color = $(if ($m -eq 5) { $theme.low5 } else { $theme.low3 }); armed = $armedMinutes -eq $m } }
            }
        }

        if ($position -gt 0 -and $null -ne $status.averagePrice) { @{ price = [double]$status.averagePrice; from = $null; cost = $true; color = $theme.signal } }
    )
    Set-PanelPriceFit
    Update-PanelChartLive $status

    $price = if ($null -ne $status -and $null -ne $status.price) { [double]$status.price } else { $null }
    $below = @($script:PanelStops | Where-Object { $null -ne $price -and $_ -lt $price } | Sort-Object -Descending)
    Set-PanelText $stopGap $(if ($below.Count) { $gap = $price - $below[0]; "To stop $($gap.ToString('0.00', $script:PanelCulture)) · $(($gap / $price * 100).ToString('0.0', $script:PanelCulture))%" } else { '' })

    $guardText, $guardColor = if ($null -eq $binding -or $null -eq $position) { '', $theme.muted }
        elseif ($blind -and $null -eq $backup) { 'Stop inactive', $theme.red }
        elseif (@($watchers | Where-Object { $_.action -cin 'stop-one', 'trailing-stop', 'lower-low' }).Count) { 'Stop armed', $theme.text }
        elseif ($position -gt 0) { 'No stop set', $theme.red }
        else { 'No position', $theme.muted }
    Set-PanelText $guard $guardText

    $state.guardAlarm = $guardColor -eq $theme.red
    if (!$state.guardAlarm -and $guard.ForeColor -ne $guardColor) { $guard.ForeColor = $guardColor }
    $chart.Invalidate(); $sessionBar.Invalidate()
    if ($null -ne $binding -and $authorized) {
        $end = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$binding.sessionEnd).ToLocalTime().ToString('MMM d HH:mm', $script:PanelCulture)

        $funds = if ($null -ne $status -and $null -ne $status.accountValue) { "Equity $(Format-PanelMoney $status.accountValue) · available $(Format-PanelMoney $status.buyingPower) · " } else { '' }
        Set-PanelText $sessionInfo "$(if ($binding.account) { "Account $($binding.account) · " })${funds}rules watched until $end"
    } else { Set-PanelText $sessionInfo '' }
    Publish-PanelStatus $(if ($null -eq $binding) { if ($working -or $launching) { 'checking' } else { 'unbound' } }
        elseif ($null -ne $state.restarting) { 'restarting' } elseif ($state.unknown) { 'unknown' } elseif (!$authorized) { 'expired' } elseif ($locked) { 'blocked' } else { 'bound' })
    Set-PanelFit
}
function Invoke-PanelUi([scriptblock]$Action) {
    try { & $Action } catch { Add-PanelLog $_.Exception.Message }
    try { Update-PanelView } catch { Write-PanelError $_.Exception 'Update-PanelView' }
}

$script:PanelErrorLog = Join-Path $root 'output/price_alert/panel/panel-errors.log'
function Write-PanelError($Exception, [string]$Where = '') {
    try {
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($script:PanelErrorLog))
        [IO.File]::AppendAllText($script:PanelErrorLog, "$([DateTime]::Now.ToString('yyyy-MM-dd HH:mm:ss')) $Where $($Exception.GetType().FullName): $($Exception.Message)`r`n$($Exception.StackTrace)`r`n", $script:PanelUtf8)
    } catch { }
}
[Windows.Forms.Application]::add_ThreadException({ param($sender, $e) Write-PanelError $e.Exception 'ThreadException' })
function Invoke-PanelBridge([string]$Action, [string]$Channel, [string]$Intent = '') {
    if ($null -ne $state.task) { throw 'The previous step is not finished; wait a moment.' }
    if (!$CheckLayout -and $Action -ceq 'send') {
        $guardIntent=ConvertFrom-Json $Intent
        if($guardIntent.action -cin 'buy-one','close-all','breakout-one','stop-one','lower-low','trailing-stop') {
            if(!$state.status.delivery){throw 'The backend does not provide the unified pending-confirmation guard; update the backend first.'}
            if($state.status.delivery.error){throw $state.status.delivery.error}

        }
    }
    $shell = [powershell]::Create()
    $shell.Runspace = $state.worker
    [void]$shell.AddScript({
        param($Path, $Action, $Pipe, $Payload)
        $ErrorActionPreference = 'Stop'
        try { @{ success = $true; text = (& $Path -Action $Action -Channel $Pipe -Intent $Payload) } }
        catch {
            $cause = $_.Exception
            while ($null -ne $cause.InnerException) { $cause = $cause.InnerException }
            @{ success = $false; notReceived = $_.Exception.Message -match 'NOT_RECEIVED'; noListener = $cause -is [TimeoutException]; text = $_.Exception.Message }
        }
    }).AddArgument($bridgePath).AddArgument($Action).AddArgument($Channel).AddArgument($Intent)
    try { $state.task = @{ kind = $Action; shell = $shell; wait = $shell.BeginInvoke(); channel = $Channel } }
    catch { $shell.Dispose(); throw }
}
function Connect-PanelSession {
    if ($null -ne $state.binding) { return }
    Invoke-PanelBridge 'status' $state.channel
}

function Start-PanelExecutorProcess([string]$Sym, [string]$Pipe) {
    [void][IO.Directory]::CreateDirectory($eventDir)
    $info = New-Object Diagnostics.ProcessStartInfo
    $info.FileName = Join-Path $env:SystemRoot 'System32\cmd.exe'
    $info.Arguments = "/d /c node resident-local.cjs $Pipe --resident auto $Sym 1>..\output\price_alert\resident-events\launch-$Pipe-out.log 2>..\output\price_alert\resident-events\launch-$Pipe-err.log"
    $info.WorkingDirectory = $PSScriptRoot
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    [Diagnostics.Process]::Start($info)
}
function Test-PanelPipeGone([string]$Pipe) {

    try {
        $name = "\\.\pipe\TradingSys-$([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)-$Pipe"
        return @([IO.Directory]::GetFiles('\\.\pipe\') | Where-Object { $_ -ieq $name }).Count -eq 0
    } catch { return $false }
}
function Clear-PanelStaleExecutor([string]$Pipe) {

    try {
        $nodes = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -Property ProcessId, ParentProcessId, Name, CommandLine, CreationDate)
        $file = Join-Path $eventDir "$Pipe.jsonl"
        $rows = @()
        if ([IO.File]::Exists($file)) { $rows = @(Get-Content -LiteralPath $file -Tail 80 -Encoding UTF8 | Where-Object { $_.Trim() } | ForEach-Object { ConvertFrom-Json -InputObject $_ }) }
        $found = Select-PanelStaleExecutor $nodes $rows $Pipe ([datetime]::UtcNow) (Test-PanelPipeGone $Pipe)
        if ($found.kill.Count) {
            $all = @(Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, CreationDate)
            foreach ($id in $found.kill) { foreach ($victim in (Get-PanelProcessTree $all $id)) { Stop-Process -Id $victim -Force -ErrorAction SilentlyContinue } }
            Add-PanelLog 'The previous backend did not exit cleanly and was force-stopped.'
            return $true
        }
        return [bool]$found.wait
    } catch { return $false }
}
function Get-PanelLaunchFailure([datetime]$Since, [string]$Pipe) {
    try {
        $file = Join-Path $eventDir "$Pipe.jsonl"
        if ([IO.File]::Exists($file)) {
            foreach ($line in @(Get-Content -LiteralPath $file -Tail 30 -Encoding UTF8)) {
                if (!$line.Trim()) { continue }
                $entry = ConvertFrom-Json -InputObject $line
                if ($entry.event -ceq 'fatal' -and [datetime]::Parse($entry.loggedAt).ToUniversalTime() -ge $Since) { $found = [string]$entry.message }
            }
        }
    } catch { }
    $found
}
function Stop-PanelLaunch([string]$Reason) {

    $sym = if ($null -ne $state.launch -and $state.launch.symbol) { [string]$state.launch.symbol } elseif ($null -ne $state.want) { [string]$state.want.symbol } else { $symbol.Text.Trim().ToUpperInvariant() }
    $state.launch = $null
    if ($null -eq $state.want -or $state.want.symbol -cne $sym) { $state.want = @{ symbol = $sym; failures = 0; dmSent = $false } }
    $state.want.failures++
    $wait = Get-PanelRetryMinutes $state.want.failures
    $state.want.next = [datetime]::UtcNow.AddMinutes($wait)
    $why = Convert-PanelReason $Reason
    $state.launchNote = "Startup failed: $($why.TrimEnd('.')). Retrying in $wait min (failed $($state.want.failures) times in a row); you can also click `"Restart`" now."
    Add-PanelLog $state.launchNote
    if ($state.want.failures -eq 3) {
        $state.want.dmSent = $true
        Send-PanelDm "[Trading Panel] The backend failed to start 3 times in a row ($sym): $($why.TrimEnd('.')). There is no backend now and stops are not working. The panel retries every 5 minutes; the dedicated Chrome must be open and thinkorswim signed in."
    }
}

function Step-PanelRetryLaunch {
    $want = $state.want
    if ($null -eq $want -or $null -ne $state.binding -or $null -ne $state.launch -or $null -ne $state.task) { return }
    if ([datetime]::UtcNow -lt $want.next) { return }
    $want.next = [datetime]::UtcNow.AddMinutes((Get-PanelRetryMinutes $want.failures))
    $symbol.Text = [string]$want.symbol
    Add-PanelLog $(if ($want.failures -gt 0) { "Auto-retrying backend start: $($want.symbol) (failed $($want.failures) times in a row so far)…" } else { "Reconnecting to the backend: $($want.symbol)…" })
    Connect-PanelSession
    if ($null -ne $state.task) { $state.task.retry = $true }
}
function Start-PanelLaunch([string]$Phase) {
    $sym = Convert-PanelSymbol $symbol.Text

    if ($Phase -ceq 'probe' -and (Get-PanelViewChannel $sym) -cne $state.channel) { Set-PanelView $sym; return }
    if ($null -ne $state.task) { throw 'The previous step is not finished; wait a moment.' }
    if ($null -ne $state.launch) { throw 'Starting; wait a moment.' }
    $active = @(Get-PanelActive)
    $waiting = @($active | Where-Object { $_.phase -cne 'reconcile' })
    if ($Phase -ceq 'probe' -and $waiting.Count -and !$state.unknown) {

        $what = if ($null -ne $state.binding -and $state.binding.symbol -ceq $sym) { 'untriggered stops are restored automatically when the backend comes back, and breakout buys are cancelled' } else { 'untriggered rules will be cancelled' }
        $answer = [Windows.Forms.MessageBox]::Show($form, "There are still $($waiting.Count) active instruction(s). If you continue, $what (orders already sent to the broker are not affected). Continue?", 'Switch / Restart', 'YesNo', 'Warning')
        if ($answer -ne [Windows.Forms.DialogResult]::Yes) { return }
    }

    $bound = $state.binding
    $from = $null
    if ($Phase -ceq 'probe' -and $null -ne $bound -and $bound.fastSwitch -eq $true -and $bound.symbol -cne $sym -and !$state.unknown -and
        !$state.blocked.ContainsKey($bound.sessionId) -and (Test-PanelLiveBinding $bound) -and $state.log) {
        $from = @{ sessionId = [string]$bound.sessionId; log = $state.log; offset = $state.offset }
        $Phase = 'switch'
    }
    $symbol.Text = $sym
    Save-PanelPrefs
    Clear-PanelBinding
    $state.launchNote = ''
    $now = [datetime]::UtcNow
    $state.lastLaunch = $now
    $state.launch = @{ phase = $Phase; symbol = $sym; channel = (Get-PanelViewChannel $sym); startedAt = $now; deadline = $now.AddSeconds(90); next = $now; from = $from }
}

function Set-PanelView([string]$Sym) {
    if ($null -ne $state.task) { $state.viewNext = $Sym; return }
    $state.viewNext = $null
    $state.launch = $null; $state.want = $null; $state.launchNote = ''
    Clear-PanelBinding
    $receipts.Items.Clear(); $logBar.Invalidate()
    $state.channel = Get-PanelViewChannel $Sym
    $state.viewWant = $Sym
    $state.others = @(); $state.othersAt = [datetime]::MinValue
    $symbol.Text = $Sym
    Set-PanelLastQuantity $Sym
    Save-PanelPrefs
    Connect-PanelSession
}

$script:PanelLastQtyPath = Join-Path $root 'output/price_alert/last-buy-qty.json'
$script:PanelQtyEditedAt = [datetime]::MinValue; $script:PanelQtyAuto = $false
function Set-PanelLastQuantity([string]$Sym) {
    if (!$Sym -or $Sym -ceq $state.qtyFor) { return }
    $state.qtyFor = $Sym
    if ($quantity.Focused) { return }
    $n = Get-PanelLastQuantity $script:PanelLastQtyPath $Sym
    if ($null -eq $n -or $quantity.Text.Trim() -ceq [string]$n) { return }
    $script:PanelQtyAuto = $true
    try { $quantity.Text = [string]$n } finally { $script:PanelQtyAuto = $false }
    Save-PanelPrefs
}
function Step-PanelView { if ($null -ne $state.viewNext -and $null -eq $state.task) { Set-PanelView $state.viewNext } }

function Test-PanelViewTarget([string]$Sym) { $Sym -cmatch '^[A-Z]{1,5}$' -and (Get-PanelChannel $Sym) -cne 'trade' -and (Get-PanelChannel $Sym) -cne $state.channel }

function Get-PanelViewChannel([string]$Sym) {
    $ch = Get-PanelChannel $Sym
    if ($ch -cne 'trade') { return $ch }
    if (@(@(Get-PanelPinnedSymbols) | ForEach-Object { $_.ToLowerInvariant() }) -ccontains $state.channel) { 'trade' } else { $state.channel }
}

function Step-PanelOthers {
    $now = [datetime]::UtcNow
    if ($now -lt $state.othersAt) { return }
    $state.othersAt = $now.AddSeconds(1)
    $state.others = @(foreach ($sym in @(Get-PanelPinnedSymbols)) {
        $ch = $sym.ToLowerInvariant()
        if ($ch -ceq $state.channel) { continue }
        $s = Read-PanelOtherStatus (Join-Path $eventDir "$ch.status.json")
        if ($null -ne $s -and $s.symbol -ceq $sym) { $s }
    })
}

function Test-PanelStackUp([string]$Channel) {
    try {
        $file = Join-Path $eventDir "$Channel.status.json"
        if ([IO.File]::Exists($file) -and [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - [long](([IO.File]::ReadAllText($file, $script:PanelUtf8) | ConvertFrom-Json).at) -lt 15000) { return $true }
    } catch { }
    try { @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -Property CommandLine -ErrorAction Stop | Where-Object { [string]$_.CommandLine -match "resident-local\.cjs`"?\s+$([regex]::Escape($Channel))\s+--resident\s" }).Count -gt 0 }
    catch { $true }
}
function Step-PanelPinned {
    $now = [datetime]::UtcNow
    if ($now -lt $state.pinnedNext) { return }
    $state.pinnedNext = $now.AddSeconds(30)
    foreach ($sym in @(Get-PanelPinnedSymbols)) {
        $ch = $sym.ToLowerInvariant()
        if ($ch -ceq $state.channel) { continue }
        if ($state.pinnedAt.ContainsKey($ch) -and ($now - $state.pinnedAt[$ch]).TotalSeconds -lt 120) { continue }
        if (Test-PanelStackUp $ch) { continue }
        if (Clear-PanelStaleExecutor $ch) { continue }
        $state.pinnedAt[$ch] = $now
        try { $p = Start-PanelExecutorProcess $sym $ch; if ($null -ne $p) { $p.Dispose() }; Add-PanelLog "$sym backend was not running; started it in the background." }
        catch { Add-PanelLog "$sym backend could not be started: $($_.Exception.Message)" }
    }
}
function Invoke-PanelSwitch {

    $typed = $symbol.Text.Trim().ToUpperInvariant()
    $current = $null -ne $state.binding -and $state.binding.symbol -ceq $typed
    if ($current) {
        $other = Get-PanelOtherSymbol $typed $state.other
        if (!$other) { return }
        $symbol.Text = $other
    }
    $view = $state.channel
    try { Start-PanelLaunch 'probe' }
    finally { if ($current -and $null -eq $state.launch -and $state.channel -ceq $view -and $null -eq $state.viewNext) { $symbol.Text = $typed } }
}

function Get-PanelSwitchRowWidth { $rows = @{}; foreach ($c in $switchRow.Controls) { if (Test-PanelShown $c) { $r = $switchRow.GetRow($c); $rows[$r] = [int]$rows[$r] + $c.Width + $c.Margin.Horizontal } }; $w = 0; foreach ($v in $rows.Values) { if ($v -gt $w) { $w = $v } }; $w }

function Invoke-PanelSwitchTo([string]$Sym) {
    if ($Sym -cnotmatch '^[A-Z]{1,5}$') { return }
    $before = $symbol.Text; $view = $state.channel
    $symbol.Text = $Sym
    try { Start-PanelLaunch 'probe' }
    finally { if ($null -eq $state.launch -and $state.channel -ceq $view -and $null -eq $state.viewNext) { $symbol.Text = $before } }
}
function Set-PanelLaunchFull([string]$Why, [string]$Phase = 'probe') {

    Add-PanelLog "The fast switch did not go through ($Why); doing a full restart instead."
    $now = [datetime]::UtcNow
    $state.launch.phase = $Phase; $state.launch.from = $null; $state.launch.next = $now; $state.launch.deadline = $now.AddSeconds(90)
}
function Step-PanelLaunch {
    $launch = $state.launch
    if ($null -eq $launch -or $null -ne $state.task) { return }
    $now = [datetime]::UtcNow
    if ($now -lt $launch.next) { return }
    if ($launch.phase -ceq 'spawn') {
        if (Clear-PanelStaleExecutor $launch.channel) {
            if ($now -gt $launch.deadline) { Stop-PanelLaunch 'The previous backend could not be stopped within 90 seconds.' } else { $launch.next = $now.AddMilliseconds(500) }
            return
        }
        $launch.phase = 'waiting'; $launch.startedAt = $now; $launch.next = $now.AddSeconds(2)
        try { $launch.process = Start-PanelExecutorProcess $launch.symbol $launch.channel }
        catch { Stop-PanelLaunch "Cannot start the backend: $($_.Exception.Message)" }
        return
    }
    if ($launch.phase -ceq 'waiting') {
        $fatal = Get-PanelLaunchFailure $launch.startedAt $launch.channel
        if ($fatal) { Stop-PanelLaunch $fatal; return }

        if ($null -ne $launch.process -and $launch.process.HasExited -and ($now - $launch.process.ExitTime.ToUniversalTime()).TotalSeconds -gt 3) {
            Stop-PanelLaunch 'The backend exited right after starting.'; return
        }
    }
    if ($launch.phase -ceq 'switch') {

        $launch.switchId = [guid]::NewGuid().ToString('N')
        $launch.phase = 'switching'; $launch.switchUntil = $now.AddSeconds(15); $launch.arrived = $false
        Invoke-PanelBridge 'send' $launch.channel (@{ action = 'switch'; id = $launch.switchId; symbol = $launch.symbol; sessionId = $launch.from.sessionId } | ConvertTo-Json -Compress)
        $state.task.switch = $true
        return
    }
    if ($launch.phase -ceq 'switching' -and !$launch.arrived) {

        try {
            $data = Read-PanelEvents $launch.from.log $launch.from.offset
            $launch.from.offset = $data.offset
            foreach ($record in $data.records) {
                if ($record.sessionId -cne $launch.from.sessionId) { continue }
                if ($record.event -ceq 'ready' -and $record.symbol -ceq $launch.symbol) { $launch.arrived = $true }
                elseif ($record.event -ceq 'serviceStopped') { Set-PanelLaunchFull 'the backend exited' 'spawn'; return }
                elseif ($record.event -ceq 'result' -and $record.id -ceq $launch.switchId -and $record.status -ceq 'rejected') { Set-PanelLaunchFull (Convert-PanelReason ([string]$record.reason)); return }
            }
        } catch { Set-PanelLaunchFull 'the backend log could not be read'; return }
        if (!$launch.arrived) {
            if ($now -gt $launch.switchUntil) { Set-PanelLaunchFull 'not ready within 15 seconds' }
            return
        }
    }
    if ($now -gt $launch.deadline) { Stop-PanelLaunch 'Not ready within 90 seconds (the dedicated Chrome must be open and thinkorswim signed in).'; return }
    $launch.next = $now.AddSeconds(1)
    Invoke-PanelBridge 'status' $launch.channel
}
function Receive-PanelLaunchStatus($Reply) {
    $launch = $state.launch
    $now = [datetime]::UtcNow
    switch -CaseSensitive ($launch.phase) {
        'probe' {
            if ($Reply.success) {

                $ping = $Reply.text | ConvertFrom-Json -ErrorAction Stop
                Invoke-PanelBridge 'send' $launch.channel (@{ action = 'shutdown'; sessionId = [string]$ping.sessionId } | ConvertTo-Json -Compress)
                $state.task.shutdown = $true
                $launch.phase = 'stopping'; $launch.stopUntil = $now.AddSeconds(20); $launch.next = $now.AddSeconds(1)
            } else { $launch.phase = 'spawn'; $launch.next = $now }
        }
        'stopping' {
            if (!$Reply.success) { $launch.phase = 'spawn'; $launch.next = $now.AddSeconds(1) }
            elseif ($now -gt $launch.stopUntil) { Stop-PanelLaunch 'The previous executor did not exit within 20 seconds.' }
        }
        'waiting' {
            if ($Reply.success) {
                $ping = $Reply.text | ConvertFrom-Json -ErrorAction Stop
                try {
                    Complete-PanelConnection $ping $launch.channel (Join-Path $eventDir "$($launch.channel).jsonl")
                    $state.launch = $null
                } catch { if ($null -ne $state.binding) { $state.launch = $null; throw } }
            }
        }
        'switching' {

            if (!$Reply.success) { Set-PanelLaunchFull 'the backend is unreachable' 'spawn'; return }
            $ping = $Reply.text | ConvertFrom-Json -ErrorAction Stop
            try {
                Complete-PanelConnection $ping $launch.channel (Join-Path $eventDir "$($launch.channel).jsonl")
                $state.launch = $null
            } catch {
                if ($null -ne $state.binding) { $state.launch = $null; throw }
                if ($now -gt $launch.switchUntil) { Set-PanelLaunchFull 'not ready within 15 seconds' }
            }
        }
    }
}
function Step-PanelRecover {

    if (!$state.unknown -or $null -eq $state.binding -or $null -ne $state.launch -or $null -ne $state.task) { return }
    if ($null -ne $state.restarting) { return }
    if (([datetime]::UtcNow - $state.lastLaunch).TotalSeconds -lt 45) { return }

    if (([datetime]::UtcNow - $state.unknownAt).TotalSeconds -lt 10 -and (Get-Process -Id ([int]$state.binding.pid) -ErrorAction SilentlyContinue)) { return }

    if (@($state.pending.Values | Where-Object { $_.phase -cin 'delivery', 'signal', 'dispatched', 'resting', 'reconcile', 'unknown' }).Count) {
        Add-PanelLog 'An order was still not verified when the executor exited: restarting anyway. The new backend re-reads the position and open orders from the broker, and its pending-confirmation record keeps blocking duplicates of that order. Please check open orders and position at the broker.'
    }
    elseif ($state.pending.Count) { Add-PanelLog 'The executor exited and the rules it was watching are no longer active. Set them again after the restart.' } else { Add-PanelLog 'The executor exited; restarting…' }
    Invoke-PanelSound 'Hand'
    Start-PanelLaunch 'spawn'
}

function Test-PanelPort([int]$Port) {
    $client = New-Object Net.Sockets.TcpClient
    try {
        $wait = $client.BeginConnect('127.0.0.1', $Port, $null, $null)
        if (!$wait.AsyncWaitHandle.WaitOne(400)) { return $false }
        $client.EndConnect($wait); $true
    } catch { $false } finally { $client.Close() }
}
function Start-PanelHidden([string]$File, [string]$Arguments, [switch]$Capture) {
    $info = New-Object Diagnostics.ProcessStartInfo
    $info.FileName = $File; $info.Arguments = $Arguments; $info.WorkingDirectory = $PSScriptRoot
    $info.UseShellExecute = $false; $info.CreateNoWindow = $true
    if ($Capture) { $info.RedirectStandardOutput = $true; $info.StandardOutputEncoding = [Text.Encoding]::UTF8 }
    [Diagnostics.Process]::Start($info)
}
function Start-PanelRepair([bool]$Auto) {
    if ($null -ne $state.repair) { if ($Auto) { return }; throw 'Repair in progress; wait a moment.' }
    $sym = if ($null -ne $state.binding) { [string]$state.binding.symbol } else { Convert-PanelSymbol $symbol.Text }
    $chartByBackend = $false
    if (!$Auto) {
        Add-PanelLog 'Repair: check started (no orders are placed; if a stop is waiting, the trading page is only read, not touched)'

        if (!(Test-PanelPort 9222)) {
            try { (Start-PanelHidden 'schtasks.exe' '/run /tn "<<CHROME_SCHEDULED_TASK_NAME>>"').Dispose() } catch { }
            Add-PanelLog 'The dedicated Chrome was not running and has been started. Sign in to thinkorswim there, then click "Restart".'
        }
        if (!(Test-PanelPort 8766)) {
            try { (Start-PanelHidden 'schtasks.exe' '/run /tn "<<MARKET_BRIDGE_TASK_NAME>>"').Dispose() } catch { }
            Add-PanelLog 'The Schwab market-data bridge was not running and has been started.'
        }

        if ($null -ne $state.task -or $null -ne $state.launch) { Add-PanelLog 'The backend is busy; the trading page was not checked this time.' }
        elseif ($null -eq $state.binding) { Connect-PanelSession }
        elseif ($state.unknown) { Add-PanelLog 'The backend has exited; the panel restarts it by itself.' }
        elseif (!(Test-PanelLiveBinding $state.binding)) { Add-PanelLog 'The session is over; click "Restart" to start a new one.' }
        elseif ($state.binding.pageRepair -ne $true) { Add-PanelLog 'The backend is an old version without the "check trading page now" step (it already repairs the page by itself when ordering or when a stop triggers). It is available after the next backend restart.' }
        else {
            $intent = New-PanelIntent $state.binding $sym 'repair' '' '' '' ''
            Invoke-PanelBridge 'send' $state.endpoint ($intent | ConvertTo-Json -Compress -Depth 5)
            $state.task.id = $intent.id; $state.task.sessionId = $intent.sessionId; $state.task.seen = $false
            $state.task.cancel = $true; $state.task.lost = 'The page-check command was not delivered; the page was not checked this time.'

            if ($state.binding.chartRepair -eq $true) { $chartByBackend = $true }
        }
    }

    $backendRunning = $null
    if (!$chartByBackend) {
        if ($null -ne $state.launch) { $backendRunning = $true }
        else { try { $backendRunning = Test-PanelBackendProcess @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -Property ProcessId, CommandLine -ErrorAction Stop) } catch { $backendRunning = $null } }
    }
    switch (Get-PanelChartRepairRoute $chartByBackend $backendRunning) {
        'backend' { }
        'skip' { Add-PanelLog 'The TradingView chart was not checked separately: the backend is running and is in charge of the chart (the panel does not start a second repair, so the two do not act on TradingView at once).' }
        'unknown' { Add-PanelLog 'Cannot tell whether the backend is running, so the TradingView chart was not checked (the panel must not repair it while the backend runs). Try again in a moment.' }
        'direct' { $state.repair = @{ process = (Start-PanelHidden 'node.exe' "chart-repair.cjs $sym" -Capture); auto = $Auto; deadline = [datetime]::UtcNow.AddSeconds($script:PanelChartRepairWaitSeconds) } }
    }
}
function Step-PanelRepair {
    $job = $state.repair
    $now = [datetime]::UtcNow
    if ($null -ne $job) {
        if ($job.process.HasExited) {
            $state.repair = $null
            try { $text = $job.process.StandardOutput.ReadToEnd() } catch { $text = '' } finally { $job.process.Dispose() }
            foreach ($line in @(Convert-PanelRepairOutput $text $job.auto)) { Add-PanelLog $line }
        } elseif ($now -gt $job.deadline) {
            $state.repair = $null
            try { $job.process.Kill() } catch { } finally { $job.process.Dispose() }
            Add-PanelLog 'The TradingView chart repair did not finish within 5 minutes and was stopped.'
        }
        return
    }

}

function Get-PanelWaitingLow { @(Get-PanelActive | Where-Object { $_.phase -ceq 'received' -and $_.action -ceq 'lower-low' })[0] }
function Get-PanelShownBuffer {
    $wait = Get-PanelWaitingLow
    if ($null -ne $wait) { if ([string]$wait.buffer -ceq 'none') { 'none' } else { 'atr' } } else { $state.lowBuffer }
}

function Set-PanelLowBuffer([string]$Want) {
    if ($null -ne (Get-PanelWaitingLow)) {
        if ((Get-PanelShownBuffer) -cne $Want) { Send-PanelIntent 'lower-buffer' $Want }
        return
    }
    $state.lowBuffer = $Want
    Save-PanelPrefs
}

function Send-PanelOrderRoute([string]$Route) {
    if ($null -ne $state.task) { throw 'The previous step is not finished; wait a moment.' }
    if ($null -eq $state.binding -or !(Test-PanelLiveBinding $state.binding)) { throw 'Not ready yet; wait a moment or click "Restart".' }
    $intent = New-PanelIntent $state.binding $state.binding.symbol 'order-route' '' '' '' '' 'none' '' 3 'atr' $Route
    Invoke-PanelBridge 'send' $state.endpoint ($intent | ConvertTo-Json -Compress -Depth 5)
    $state.task.id = $intent.id; $state.task.sessionId = $intent.sessionId; $state.task.seen = $false
    $state.task.cancel = $true; $state.task.lost = 'The order-route command was not delivered; nothing changed.'
}

function Send-PanelBarSource([string]$Source) {
    if ($null -ne $state.task) { throw 'The previous step is not finished; wait a moment.' }
    if ($null -eq $state.binding -or !(Test-PanelLiveBinding $state.binding)) { throw 'Not ready yet; wait a moment or click "Restart".' }
    $intent = New-PanelIntent $state.binding $state.binding.symbol 'bar-source' '' '' '' '' 'none' '' 3 'atr' $Source
    Invoke-PanelBridge 'send' $state.endpoint ($intent | ConvertTo-Json -Compress -Depth 5)
    $state.task.id = $intent.id; $state.task.sessionId = $intent.sessionId; $state.task.seen = $false
    $state.task.cancel = $true; $state.task.lost = 'The candles-source command was not delivered; nothing changed.'
}
function Send-PanelIntent([string]$Action, [string]$Buffer = '') {

    $lowMinutes = if ($Action -ceq 'lower-low-5') { 5 } else { 3 }
    $swapBuffer = $Action -ceq 'lower-buffer'

    if (!$Buffer) { $Buffer = if ($Action -cin 'lower-low', 'lower-low-5' -and $null -ne (Get-PanelWaitingLow)) { Get-PanelShownBuffer } else { $state.lowBuffer } }
    if ($swapBuffer) {
        $wait = Get-PanelWaitingLow
        if ($null -eq $wait -or !$priceStop.Enabled) { throw 'The low-stop level cannot be changed right now.' }
        if (!(Test-PanelLowBuffer $state.binding)) { throw 'The running backend is an old version; its low stop can only keep a buffer. Click "Restart" below to load the new version, then try again.' }
        $lowMinutes = if ([int]$wait.minutes -eq 5) { 5 } else { 3 }
        $Action = 'lower-low'
        $button = $bufferButtons[0]
    } else {
        $button = switch -CaseSensitive ($Action) { 'buy-one' { $buy } 'close-all' { $close } 'trailing-stop' { $trailSet } 'stop-one' { $priceStop } 'lower-low' { $lower } 'lower-low-5' { $lower5 } 'breakout-one' { $breakout } 'cancel' { $cancel } }
        if (!$button -or !$button.Enabled) { throw 'This action is not available right now.' }
    }
    $trigger = if ($Action -ceq 'breakout-one') { $breakoutThreshold.Text } else { $threshold.Text }
    if ($Action -ceq 'trailing-stop') { $trigger = $trailPercent.Text }

    $sel = [Math]::Max(0, $stopKind.SelectedIndex)
    $kind = if ($Action -ceq 'buy-one' -and $state.adding) { 'none' } else {
        $lowPart = if ($sel -band 2) { 'lower' } elseif ($sel -band 4) { 'lower5' } else { '' }
        if ($sel -band 1) { if ($lowPart) { $lowPart -replace 'lower', 'both' } else { 'price' } } elseif ($lowPart) { $lowPart } else { 'none' }
    }

    if ($Action -ceq 'lower-low-5') { $Action = 'lower-low' }

    $quantityArg = $quantity.Text
    $useMax = $Action -ceq 'buy-one' -and [bool]$state.maxQty
    if ($Action -ceq 'breakout-one' -and $state.maxQty) { throw 'Breakout buy cannot use Max: click Max to turn it off, then enter the share count by hand.' }
    if ($useMax) {
        $maxInfo = Get-PanelMaxBuy $state.binding $state.status $limit.Text
        if ($null -eq $maxInfo.quantity) { throw "Max order not placed: $($maxInfo.reason)" }
        $quantityArg = [string]$maxInfo.quantity
    }
    $intent = New-PanelIntent $state.binding $symbol.Text $Action $quantityArg $trigger $(if ($swapBuffer) { '' } else { $limit.Text }) $minutes.Text $kind $stopPrice.Text $lowMinutes $Buffer -Max $useMax
    Invoke-PanelBridge 'send' $state.endpoint ($intent | ConvertTo-Json -Compress -Depth 5)
    $state.task.id = $intent.id
    $state.task.sessionId = $intent.sessionId
    $state.task.seen = $false
    $state.task.cancel = $Action -ceq 'cancel'
    if ($Action -cne 'cancel') {
        $state.pending[$intent.id] = @{ id = $intent.id; action = $Action; symbol = $intent.symbol; quantity = $intent.quantity; threshold = $intent.threshold
            intent = $intent; retriedAt = [datetime]::UtcNow; limit = $intent.limit; minutes = $intent.minutes; buffer = $intent.buffer; live = $true; phase = 'delivery'; deadline = [datetime]::UtcNow.AddSeconds(8) }
        Save-PanelPrefs
    }
    if (!$swapBuffer) { $limit.Clear() }
}
function Read-PanelSessionEvent($Event, [bool]$Replay = $false) {

    $id = [string]$Event.id
    $op = if ($id) { $state.pending[$id] }
    if ($null -ne $state.task -and $state.task.kind -ceq 'send' -and $id -and $id -ceq $state.task.id -and $Event.event -cin 'received', 'result') { $state.task.seen = $true }
    $reconcile = $Event.reconciliationRequired -eq $true -or $Event.status -ceq 'reconcile'
    $wasUnknown = $null -ne $op -and $op.phase -ceq 'unknown'
    if ($reconcile) { $state.blocked[$Event.sessionId] = 'The order was sent but its fill is not verified yet. The backend is re-reading orders and the position automatically and resumes once verified.'; $state.blockedBy[[string]$Event.sessionId] = @{ kind = 'reconcile'; at = (Get-PanelEventMs $Event) } }
    if ($Event.event -ceq 'reconciled') {
        $state.blocked.Remove($Event.sessionId); $state.blockedBy.Remove([string]$Event.sessionId)
        foreach ($key in @($state.pending.Keys)) { if ($state.pending[$key].phase -ceq 'reconcile' -and $state.pending[$key].symbol -ceq $Event.symbol) { $state.pending.Remove($key) } }
    }
    $line = if ($Event.mode -cne 'shadow' -and $Event.simulated -ne $true) { Format-PanelEvent $Event $op }
    switch -CaseSensitive ($Event.event) {
        'received' {
            if ($Event.parentId -and $state.pending.Contains([string]$Event.parentId)) { $state.pending[[string]$Event.parentId].phase = 'chained' }
            if ($id -and (!$op -or $op.phase -cin 'delivery','unknown')) {
                $state.pending[$id] = @{ id = $id; phase = 'received'; live = $Event.mode -ceq 'live'; action = $Event.action; symbol = $Event.symbol
                    quantity = $(if ($null -ne $Event.quantity) { $Event.quantity } else { $op.quantity })
                    threshold = $(if ($null -ne $Event.threshold) { $Event.threshold } else { $op.threshold })
                    limit = $(if ($null -ne $Event.limit) { $Event.limit } else { $op.limit })
                    minutes = $(if ($null -ne $Event.minutes) { $Event.minutes } else { $op.minutes })
                    buffer = $(if ($null -ne $Event.buffer) { $Event.buffer } else { $op.buffer }) }
                if ($wasUnknown) { Clear-PanelDeliveryLock ([string]$Event.sessionId) }
            }
        }
        'signal' { if ($op) { $op.phase = 'signal'; if ($Event.quantity) { $op.quantity = $Event.quantity } }; if (!$Replay -and $op -and $op.action -in $watcherActions) { Invoke-PanelSound 'Exclamation' } }
        'reference' { if ($op) { $op.reference = $Event.referenceLow; $op.referenceStart = $Event.referenceStart } }
        'merged' { if ($op) { $op.action = [string]$Event.action; if ($null -ne $Event.threshold) { $op.threshold = $Event.threshold }; if ($null -ne $Event.minutes) { $op.minutes = $Event.minutes; $op.reference = $null }; if ($null -ne $Event.buffer -and [string]$Event.buffer -cne [string]$op.buffer) { $op.buffer = $Event.buffer; $op.reference = $null } }

            if (!$Replay -and [string]$Event.buffer -cin 'atr', 'none' -and $state.lowBuffer -cne [string]$Event.buffer) { $state.lowBuffer = [string]$Event.buffer; Save-PanelPrefs } }
        'dispatched' { if ($op) { $op.phase = 'dispatched'; if ($Event.quantity) { $op.quantity = $Event.quantity } } }
        'pending' { if ($op) { $op.phase = 'resting' } }
        'fillVerified' { if ($op) { $op.phase = 'verified'; if ($Event.quantity) { $op.quantity = $Event.quantity } }; if (!$Replay) { Invoke-PanelFillSound (Get-PanelFillSide $Event $op) } }
        'error' { if (!$Replay) { Invoke-PanelSound 'Hand' } }
        'result' {
            if ($Event.status -ceq 'duplicate') { break }
            foreach ($finished in @($id, [string]$Event.stopId)) {
                if (!$finished -or !$state.pending.Contains($finished)) { continue }
                if ($reconcile) { $state.pending[$finished].phase = 'reconcile' }
                elseif ($Event.status -ceq 'disconnected' -and $Event.synthetic -eq $true) { $state.pending.Remove($finished) }
                elseif ($Event.status -ceq 'disconnected') { $state.unknown = $true; $state.unknownAt = [datetime]::UtcNow }
                else { $state.pending.Remove($finished) }
            }
            if ($wasUnknown -and !$reconcile) { Clear-PanelDeliveryLock ([string]$Event.sessionId) }
            if ($Event.status -cin 'disconnected', 'disconnected-position-needs-attention' -and $Event.synthetic -ne $true) { $state.unknown = $true; $state.unknownAt = [datetime]::UtcNow }
        }
        'fatal' { $state.unknown = $true; $state.unknownAt = [datetime]::UtcNow }
        'serviceStopped' { $state.unknown = $true; $state.unknownAt = [datetime]::MinValue; $state.restarting = $null }
        'executorRestarting' {

            if ($null -ne $state.binding -and (Get-Process -Id ([int]$state.binding.pid) -ErrorAction SilentlyContinue)) {
                $state.unknown = $false
                $state.restarting = @{ attempt = $Event.attempt; reason = [string]$Event.reason
                    until = [DateTimeOffset]::FromUnixTimeMilliseconds((Get-PanelEventMs $Event) + [long]$Event.delayMs).UtcDateTime }
            } else { $state.unknown = $true; $state.unknownAt = [datetime]::MinValue }
        }
    }
    if ($line -and !($Replay -and $Event.event -cin 'reference', 'retry', 'warning')) { Add-PanelLog $line $(if ($Event.at) { $Event.at } else { $Event.loggedAt }) }
}
function Complete-PanelConnection($Ping, [string]$Channel, [string]$Path) {
    $data = Read-PanelEvents $Path 0 -Tolerant
    $rows = @($data.records | Where-Object { $_.sessionId -ceq $Ping.sessionId -and $_.pid -eq $Ping.pid })
    $readyRow = $rows | Where-Object event -CEQ 'ready' | Select-Object -Last 1

    if ($null -eq $state.launch -and $readyRow.symbol -is [string] -and $readyRow.symbol -cmatch '^[A-Z]{1,5}$') { $symbol.Text = $readyRow.symbol }
    $ready = Resolve-PanelBinding $Ping $readyRow ($rows | Where-Object event -CEQ 'bridgeReady' | Select-Object -Last 1) $symbol.Text
    if (!(Get-Process -Id $Ping.pid -ErrorAction SilentlyContinue) -or ($rows | Where-Object event -CEQ 'serviceStopped')) { throw 'The executor has already exited.' }
    $state.binding = $ready; $state.endpoint = $Channel; $state.log = $Path; $state.offset = $data.offset
    Set-PanelLastQuantity ([string]$ready.symbol)
    $state.checkAt = [datetime]::UtcNow.AddSeconds(1)

    if ($state.lastSymbol -and $state.lastSymbol -cne $ready.symbol) { $state.other = $state.lastSymbol }
    $state.lastSymbol = [string]$ready.symbol
    Save-PanelPrefs
    Add-PanelLog "Ready: $($ready.symbol)$(if ($null -ne $state.launch -and $null -ne $state.launch.from -and $null -ne $ready.switchMs) { " (fast switch, backend took $(([double]$ready.switchMs / 1000).ToString('0.0', $script:PanelCulture)) s)" })"
    $rows = Select-PanelCurrentRows $rows

    $skipped = [int]$data.bad
    foreach ($record in $rows) { try { Read-PanelSessionEvent $record $true } catch { $skipped++ } }
    if ($skipped) { Add-PanelLog "The executor log has $skipped unreadable line(s), skipped (position, open orders and active rules follow the backend status; check the broker if in doubt)." }

    if ($null -ne $state.want) {
        if ($state.want.dmSent) { Send-PanelDm "[Trading Panel] The backend is up: $($ready.symbol) (failed $($state.want.failures) times in a row before)." }
        $state.want = $null
    }
    $state.readFailSince = $null

    $wanted = $state.viewWant; $state.viewWant = $null
    if ($wanted -and $wanted -cne [string]$ready.symbol -and $null -eq $state.launch) { $symbol.Text = $wanted; Start-PanelLaunch 'probe' }
}
function Receive-PanelBridge {
    if ($null -eq $state.task -or !$state.task.wait.IsCompleted) { return }
    $task = $state.task; $state.task = $null
    try { $reply = $task.shell.EndInvoke($task.wait)[0] }
    catch { $reply = @{ success = $false; text = $_.Exception.Message } }
    finally { $task.shell.Dispose() }
    if ($task.shutdown) { return }
    if ($task.switch) {

        if (!$reply.success -and $null -ne $state.launch -and $state.launch.phase -ceq 'switching') { Set-PanelLaunchFull 'the command was not delivered' }
        return
    }
    if ($null -ne $state.launch -and $task.kind -ceq 'status') { Receive-PanelLaunchStatus $reply; return }
    if ($task.kind -ceq 'send') {
        if ($reply.success -or $task.seen) { return }
        if ($reply.notReceived) { if ($state.pending.Contains($task.id)) { $state.pending.Remove($task.id) }; Add-PanelLog 'The backend did not receive this command and it was not executed; you can send it again.'; return }
        if ($task.cancel) { Add-PanelLog $(if ($task.lost) { $task.lost } else { 'The cancel command was not delivered; the rule may still be active.' }); return }
        if ($state.pending.Contains($task.id)) { $state.pending[$task.id].phase = 'unknown'; $state.pending[$task.id].unknownAt = [datetime]::UtcNow }
        Set-PanelDeliveryLock ([string]$task.sessionId) 'Delivery not confirmed yet: looking up the command ID in the backend log (up to 30 s); duplicate orders are blocked until it is confirmed.'
        Add-PanelLog 'Delivery not confirmed yet: looking up the command ID in the backend log (up to 30 s). If it is found, its result applies; if not, it counts as undelivered and you can click again.'
        return
    }
    if (!$reply.success -and $task.retry) { Start-PanelLaunch 'spawn'; return }
    if (!$reply.success) {

        if ($state.viewWant) { $symbol.Text = $state.viewWant }
        $state.viewWant = $null
        Start-PanelLaunch 'spawn'
        return
    }
    $ping = $reply.text | ConvertFrom-Json -ErrorAction Stop
    Complete-PanelConnection $ping $task.channel (Join-Path $eventDir "$($task.channel).jsonl")
}
function Read-PanelLiveEvents {
    if ($null -eq $state.binding) { return }
    $binding = $state.binding
    $now = [datetime]::UtcNow
    $follow = $null; $arrived = $false; $restartReady = $false
    $data = $null
    try { $data = Read-PanelEvents $state.log $state.offset; $state.readFailSince = $null }
    catch {

        if ($null -eq $state.readFailSince) { $state.readFailSince = $now }
        elseif (($now - $state.readFailSince).TotalSeconds -ge 30) {
            $state.readFailSince = $null; $state.unknown = $true
            Add-PanelLog 'The executor log was unreadable for 30 seconds in a row; treating the backend as down: the panel will restart it (the restart re-reads the position and open orders from the broker).'
        }
    }
    if ($null -ne $data) {
        $state.offset = $data.offset
        foreach ($record in $data.records) {
            if ($record.sessionId -cne $binding.sessionId -or $record.pid -ne $binding.pid) { continue }

            if ($null -eq $follow -and $record.event -ceq 'switchRequested' -and $record.symbol -is [string] -and $record.symbol -cmatch '^[A-Z]{1,5}$' -and $null -eq $state.launch) { $follow = $record; continue }

            if ($null -eq $follow -and $record.event -ceq 'ready' -and ($record.autoRestart -eq $true -or $null -ne $state.restarting)) { $restartReady = $true; break }
            if ($null -eq $follow) {

                try { Read-PanelSessionEvent $record } catch { Add-PanelLog "One executor log record could not be processed and was skipped ($($record.event))." }
            }
            elseif ($record.event -ceq 'ready' -and $record.symbol -ceq $follow.symbol) { $arrived = $true }
            elseif ($record.event -ceq 'serviceStopped') { $follow = $null; $state.unknown = $true }
        }
    }
    if ($restartReady) {
        $ping = @{ sessionId = [string]$binding.sessionId; pid = [int]$binding.pid }
        $channel = $state.endpoint; $path = $state.log; $sym = [string]$binding.symbol
        Clear-PanelBinding
        foreach ($k in @($state.blockedBy.Keys)) { if ($state.blockedBy[$k].kind -ceq 'delivery') { $state.blocked.Remove($k); $state.blockedBy.Remove($k) } }
        try {
            Complete-PanelConnection $ping $channel $path
            Add-PanelLog 'The backend has auto-restarted: the position and open orders were re-read from the broker and untriggered stops were restored from the saved record (restored ones are shown under "Active").'
        } catch {

            Add-PanelLog "Could not attach after the backend auto-restart ($($_.Exception.Message)); the panel reconnects right away."
            $state.want = @{ symbol = $sym; failures = 0; dmSent = $false; next = $now.AddSeconds(2) }
        }
        return
    }
    if ($null -ne $follow) {
        if ($follow.rollover -eq $true) { Add-PanelLog "20:00 ET session rollover: the backend starts the new session in place (waiting stops are carried over) and the panel follows." }
        else { Add-PanelLog "The backend is switching to $($follow.symbol) (not requested by this panel); the panel follows." }
        $from = @{ sessionId = [string]$binding.sessionId; log = $state.log; offset = $state.offset }
        $channel = $state.endpoint
        $symbol.Text = [string]$follow.symbol
        Clear-PanelBinding
        $state.lastLaunch = $now
        $state.launch = @{ phase = 'switching'; symbol = [string]$follow.symbol; channel = $channel; startedAt = $now; deadline = $now.AddSeconds(90); next = $now; from = $from
            switchId = [string]$follow.id; switchUntil = $now.AddSeconds($(if ($follow.rollover -eq $true) { 60 } else { 15 })); arrived = $arrived }
        return
    }
    if ($now -ge $state.checkAt) {
        $state.checkAt = $now.AddSeconds(1)
        if (!(Get-Process -Id $binding.pid -ErrorAction SilentlyContinue)) { $state.unknown = $true; $state.unknownAt = [datetime]::MinValue; $state.restarting = $null }
        $state.status = Read-PanelStatus (Join-Path $eventDir "$($state.endpoint).status.json") $binding
    }
    $sid = [string]$binding.sessionId

    if ($null -ne $state.status -and $state.status.reconcile -eq $false -and $state.blockedBy.ContainsKey($sid) -and $state.blockedBy[$sid].kind -ceq 'reconcile' -and [long]$state.status.at -gt [long]$state.blockedBy[$sid].at) {
        $state.blocked.Remove($sid); $state.blockedBy.Remove($sid)
        foreach ($key in @($state.pending.Keys)) { if ($state.pending[$key].phase -ceq 'reconcile') { $state.pending.Remove($key) } }
        Add-PanelLog 'The backend finished reconciling by itself (no open orders, position verified); unlocked, you can continue.'
    }

    foreach ($op in @($state.pending.Values)) {
        if ($op.phase -ceq 'delivery' -and $now -gt $op.deadline) { $op.phase = 'unknown'; $op.unknownAt = $now }
    }
    foreach ($key in @($state.pending.Keys)) {
        $op = $state.pending[$key]
        if ($op.phase -cne 'unknown') { continue }
        if ($null -eq $op.unknownAt) { $op.unknownAt = $now }
        if (Test-PanelDeliveryClaimed $state.status $key) {
            Set-PanelDeliveryLock $sid 'The command has reached the backend (it is in the pending-confirmation record); waiting for its receipt. Duplicate orders are blocked until it is confirmed.'
        } elseif (($now - $op.unknownAt).TotalSeconds -ge 30 -and $null -ne $state.status -and !$state.unknown) {
            $state.pending.Remove($key)
            Add-PanelLog "`"$(Get-PanelRuleText $op)`" did not reach the backend (no record of it arrived within 30 s) and was not executed; you can click again."
            Clear-PanelDeliveryLock $sid
        } else {
            Set-PanelDeliveryLock $sid 'Delivery not confirmed yet: looking up the command ID in the backend log (up to 30 s); duplicate orders are blocked until it is confirmed.'
        }
    }
}

$state.chart = @{ symbol = ''; bars = @(); live = New-Object Collections.Generic.List[object]; task = $null; next = [datetime]::MinValue; span = $null; trades = @(); opend = @(); minutes = 1; source = ''; main = @(); mainAt = 0L; mainStamp = 0L; mainNext = [datetime]::MinValue }
function Step-PanelChart {
    $chartState = $state.chart
    $sym = if ($null -ne $state.binding) { [string]$state.binding.symbol } else { '' }
    if ($sym -cne $chartState.symbol) { $chartState.symbol = $sym; $chartState.bars = @(); $chartState.live.Clear(); $chartState.next = [datetime]::MinValue; $chartState.span = $null; $chartState.trades = @(); $chartState.opend = @(); $chartState.main = @(); $chartState.mainAt = 0L; $chartState.mainStamp = 0L }

    if ($sym -and !$CheckLayout -and [datetime]::UtcNow -ge $chartState.mainNext) {
        $chartState.mainNext = [datetime]::UtcNow.AddSeconds(3)
        $file = Join-Path $root "output/price_alert/tick-bars/$sym.chart.json"
        try {
            $stamp = if ([IO.File]::Exists($file)) { [IO.File]::GetLastWriteTimeUtc($file).Ticks } else { 0L }
            if ($stamp -ne $chartState.mainStamp) {
                $saved = [IO.File]::ReadAllText($file, $script:PanelUtf8) | ConvertFrom-Json
                $list = New-Object Collections.Generic.List[object]
                if ([string]$saved.symbol -ceq $sym) { foreach ($r in @($saved.rows)) { if ($r.start -and $r.close) { $list.Add((ConvertTo-PanelBar $r.start $r.close $r.open $r.high $r.low)) } } }
                $chartState.main = $list.ToArray(); $chartState.mainAt = [long]$saved.at; $chartState.mainStamp = $stamp
                $chart.Invalidate()
            }
        } catch { }
    }
    $job = $chartState.task
    if ($null -ne $job) {
        if (!$job.wait.IsCompleted) { return }
        $chartState.task = $null
        try {
            $reply = @($job.shell.EndInvoke($job.wait))
            if ($job.symbol -ceq $chartState.symbol -and $reply.Count -and $null -ne $reply[0].bars) {
                $list = New-Object Collections.Generic.List[object]
                foreach ($bar in @($reply[0].bars)) { if ($bar.time -and $bar.close) { $list.Add((ConvertTo-PanelBar $bar.time $bar.close $bar.open $bar.high $bar.low)) } }
                if ($list.Count) { $chartState.bars = $list.ToArray() }
            }
        } catch { } finally { $job.shell.Dispose() }
        $chart.Invalidate()
        return
    }
    if (!$sym -or $CheckLayout -or [datetime]::UtcNow -lt $chartState.next) { return }
    $chartState.next = [datetime]::UtcNow.AddSeconds(60)

    $chartState.trades = Read-PanelBarFile (Join-Path $root "output/price_alert/tick-bars/$sym.json")
    $chartState.opend = Read-PanelBarFile (Join-Path $root "output/price_alert/tick-bars/$sym.opend.json")
    if ($null -eq $state.chartWorker) { $state.chartWorker = [Management.Automation.Runspaces.RunspaceFactory]::CreateRunspace(); $state.chartWorker.Open() }
    $shell = [powershell]::Create()
    $shell.Runspace = $state.chartWorker
    [void]$shell.AddScript({ param($Symbol) Invoke-RestMethod -Uri "http://127.0.0.1:8766/bars?symbol=$Symbol&timeframe=1&session=extended&limit=240" -TimeoutSec 5 }).AddArgument($sym)
    try { $chartState.task = @{ shell = $shell; wait = $shell.BeginInvoke(); symbol = $sym } } catch { $shell.Dispose() }
}
function Update-PanelChartLive($Status) {
    if ($null -ne $Status -and $Status.barSource) { $state.chart.source = [string]$Status.barSource }
    if ($null -eq $Status -or $null -eq $Status.price -or $null -eq $Status.tradeTime) { return }
    $live = $state.chart.live
    $t = [long]$Status.tradeTime
    if ($live.Count -and $live[$live.Count - 1][0] -ge $t) { return }
    $live.Add(@($t, [double]$Status.price))
    while ($live.Count -gt 3000) { $live.RemoveAt(0) }
}

function ConvertTo-PanelBar($Time, $Close, $Open, $High, $Low) {
    $c = [double]$Close
    $o = if ($Open) { [double]$Open } else { $c }; $hi = if ($High) { [double]$High } else { [Math]::Max($o, $c) }; $lo = if ($Low) { [double]$Low } else { [Math]::Min($o, $c) }
    , @([long]$Time, $c, $o, [Math]::Max($hi, [Math]::Max($o, $c)), [Math]::Min($lo, [Math]::Min($o, $c)))
}

function Read-PanelBarFile([string]$Path) {
    $list = New-Object Collections.Generic.List[object]
    try {
        if ([IO.File]::Exists($Path)) { foreach ($r in @(([IO.File]::ReadAllText($Path, $script:PanelUtf8) | ConvertFrom-Json).rows)) { if ($r.start -and $r.close) { $list.Add((ConvertTo-PanelBar $r.start $r.close $r.open $r.high $r.low)) } } }
    } catch { }
    , $list.ToArray()
}

function Test-PanelPoint($P) { $P -is [array] -and $P.Count -ge 2 -and $P[0] -isnot [array] -and $P[1] -isnot [array] -and $null -ne $P[0] -and $null -ne $P[1] }
function Get-PanelChartPoints {
    $main = @($state.chart.main)
    $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    if ($main.Count -and $nowMs - [long]$state.chart.mainAt -lt 180000) {

        $bars = $main
    } else {

    $bars = @($state.chart.bars)
    $last = if ($bars.Count) { $bars[-1][0] } else { 0 }

    if (-not ([string]$state.chart.source).StartsWith('trades')) { $bars = @($bars) + @(foreach ($r in @($state.chart.opend)) { if ($r[0] -gt $last) { , $r } }) }
    $last = if ($bars.Count) { $bars[-1][0] } else { 0 }
    $bars = @($bars) + @(foreach ($r in @($state.chart.trades)) { if ($r[0] -gt $last) { , $r } })
    }
    $last = if ($bars.Count) { $bars[-1][0] + 59999 } else { 0 }
    $tail = @(foreach ($point in $state.chart.live) { if ($point[0] -gt $last) { , $point } })
    $all = @(foreach ($p in (@($bars) + @($tail))) { if (Test-PanelPoint $p) { , $p } })

    for ($i = $all.Count - 1; $i -ge 1; $i--) {
        if ($all[$i][0] - $all[$i - 1][0] -ge 7200000) { if ($all.Count - $i -ge 5) { return @($all[$i..($all.Count - 1)]) }; break }
    }
    $all
}

function Get-PanelTagSpots([double[]]$Ys, [double]$Gap) {
    if ($Ys.Count -lt 2) { return $Ys }
    $order = @(0..($Ys.Count - 1) | Sort-Object { $Ys[$_] })
    $out = [double[]]$Ys.Clone()
    for ($k = 1; $k -lt $order.Count; $k++) { $prev = $out[$order[$k - 1]]; if ($out[$order[$k]] - $prev -lt $Gap) { $out[$order[$k]] = $prev + $Gap } }
    $out
}

function Get-PanelCandles($Points, [int]$Minutes) {
    $size = [long]$Minutes * 60000
    $out = New-Object Collections.Generic.List[object]
    $cur = $null
    foreach ($p in $Points) {
        $start = [long]([Math]::Floor([double]$p[0] / $size) * $size)
        $c = [double]$p[1]
        $o = if ($p.Count -ge 5) { [double]$p[2] } else { $c }; $hi = if ($p.Count -ge 5) { [double]$p[3] } else { $c }; $lo = if ($p.Count -ge 5) { [double]$p[4] } else { $c }
        if ($null -eq $cur -or $cur.t -ne $start) { $cur = @{ t = $start; o = $o; h = $hi; l = $lo; c = $c }; $out.Add($cur) }
        else { if ($hi -gt $cur.h) { $cur.h = $hi }; if ($lo -lt $cur.l) { $cur.l = $lo }; $cur.c = $c }
    }
    $out.ToArray()
}

function Get-PanelChartDefaultSpan { [double]([int]$state.chart.minutes * 60 * 60000) }
function Set-PanelChartMinutes([int]$Minutes) {
    if ($Minutes -notin 1, 3, 5 -or [int]$state.chart.minutes -eq $Minutes) { return }
    $state.chart.minutes = $Minutes; $state.chart.span = $null
    Save-PanelPrefs
    $chart.Invalidate()
}

function Get-PanelChartWindow($Points) {
    $span = $state.chart.span
    if ($null -eq $span) { $span = Get-PanelChartDefaultSpan }
    if ([double]::IsInfinity([double]$span) -or $Points.Count -lt 2) { return $Points }
    $from = $Points[-1][0] - $span
    if ($Points[0][0] -ge $from) { return $Points }
    $i = 0; while ($Points[$i + 1][0] -le $from) { $i++ }
    $a = $Points[$i]; $b = $Points[$i + 1]
    $edge = if ($b[0] -gt $a[0]) { $a[1] + ($b[1] - $a[1]) * ($from - $a[0]) / ($b[0] - $a[0]) } else { $b[1] }
    , @($from, [double]$edge)
    for ($k = $i + 1; $k -lt $Points.Count; $k++) { , $Points[$k] }
}

function Set-PanelChartZoom([int]$Delta) {
    $points = @(Get-PanelChartPoints)
    if ($points.Count -lt 2 -or $Delta -eq 0) { return }
    $full = [double]($points[-1][0] - $points[0][0])
    if ($full -le 0) { return }
    $span = if ($null -ne $state.chart.span) { [Math]::Min([double]$state.chart.span, $full) } else { [Math]::Min((Get-PanelChartDefaultSpan), $full) }
    $span = [Math]::Max([Math]::Max(300000, [int]$state.chart.minutes * 600000), $span * [Math]::Pow(0.8, $Delta / 120.0))
    $state.chart.span = if ($span -ge $full) { [double]::PositiveInfinity } else { $span }
    $chart.Invalidate()
}

$script:PanelPriceMax = $priceLabel.Font.Size
function Set-PanelPriceFit {
    $room = $priceGrid.GetColumnWidths()[0] - 6
    if ($room -le 0) { return }
    foreach ($label in $priceMeta, $positionLabel, $stopGap, $priceCaption) { $label.MaximumSize = [Drawing.Size]::new($room, 0) }
    $quoteMeta.MaximumSize = [Drawing.Size]::new($room, 0)
    $text = if ($priceLabel.Text.Length -ge 5) { $priceLabel.Text } else { '00.00' }
    $size = $script:PanelPriceMax
    while ($size -gt 22) {
        $font = [Drawing.Font]::new($priceLabel.Font.FontFamily, [single]$size)
        $wide = [Windows.Forms.TextRenderer]::MeasureText($text, $font, [Drawing.Size]::Empty, [Windows.Forms.TextFormatFlags]'NoPadding, SingleLine').Width
        $font.Dispose()
        if ($wide -le $room) { break }
        $size -= 2
    }
    if ([Math]::Abs($priceLabel.Font.Size - $size) -gt 0.1) { $priceLabel.Font = [Drawing.Font]::new($priceLabel.Font.FontFamily, [single]$size) }

    $quote.PerformLayout()
    $need = 0
    foreach ($c in $quote.Controls) { if (Test-PanelShown $c) { $need = [Math]::Max($need, $c.Bottom + $c.Margin.Bottom) } }
    $want = [Math]::Max((Get-PanelPx 236), $need + $quote.Padding.Bottom)
    if ([Math]::Abs($priceGrid.RowStyles[0].Height - $want) -ge 1) {
        $priceGrid.RowStyles[0].Height = $want; $priceGrid.Height = $want
        if (!$script:PanelPriceFitting) { $script:PanelPriceFitting = $true; try { Set-PanelFit } finally { $script:PanelPriceFitting = $false } }
    }
}
$priceGrid.Add_Resize({ Set-PanelPriceFit })
function Set-PanelWrapWidth {
    $width = [Math]::Max((Get-PanelPx 500), $layout.ClientSize.Width - $layout.Padding.Horizontal - 10)
    $problem.MaximumSize = [Drawing.Size]::new($width, 0)
    $otherLine.MaximumSize = $problem.MaximumSize
    $moreNote.MaximumSize = [Drawing.Size]::new([Math]::Max((Get-PanelPx 500), $more.ClientSize.Width - $more.Padding.Horizontal), 0)
    $leftWidth = [Math]::Max((Get-PanelPx 300), $leftCol.ClientSize.Width - (Get-PanelPx 40))
    $activeText.MaximumSize = [Drawing.Size]::new([Math]::Max((Get-PanelPx 240), $leftWidth - $cancel.Width - (Get-PanelPx 24)), 0)
    $lowerInfo.MaximumSize = [Drawing.Size]::new([Math]::Max((Get-PanelPx 160), $rightCol.ClientSize.Width - (Get-PanelPx 40) - $lower.Width - (Get-PanelPx 10)), 0)
    $lowerInfo5.MaximumSize = $lowerInfo.MaximumSize

    foreach ($card in $script:PanelCards) {
        $inner = $card.ClientSize.Width - $card.Padding.Horizontal
        if ($inner -le 0) { continue }
        foreach ($row in $card.Controls) {
            if ($row -isnot [Windows.Forms.FlowLayoutPanel]) { continue }
            $max = [Drawing.Size]::new($inner - $row.Margin.Horizontal, 0)
            if ($row.MaximumSize -ne $max) { $row.MaximumSize = $max }
            if (!$row.WrapContents) { $row.WrapContents = $true }
        }
    }
    $infoWidth = $rules.ClientSize.Width - $rules.Padding.Horizontal - $choices.GetColumnWidths()[0]
    if ($infoWidth -gt 0) { foreach ($info in $sourceInfo, $routeInfo) { $info.MaximumSize = [Drawing.Size]::new($infoWidth, 0) } }
    $lowerInfo.MaximumSize = [Drawing.Size]::new([Math]::Max(60, $rules.ClientSize.Width - $rules.Padding.Horizontal - $lower.Width - $lower.Margin.Horizontal - $lowerInfo.Margin.Horizontal - 2), 0)
    $lowerInfo5.MaximumSize = $lowerInfo.MaximumSize
    $activeText.MaximumSize = [Drawing.Size]::new([Math]::Max(80, $activeCard.ClientSize.Width - $activeCard.Padding.Horizontal - $cancel.Width - $cancel.Margin.Horizontal - $activeText.Margin.Horizontal - 2), 0)
    Set-PanelTopFit
}

$script:PanelWordSize = 44
function Set-PanelTopFit {
    $cols = $top.GetColumnWidths()
    if ($cols.Count -lt 3 -or $cols[2] -le 0) { return }
    $room = $cols[2] - $statusBox.Margin.Horizontal
    $side = $statusSide.Width + $statusSide.Margin.Horizontal
    $size = $script:PanelWordSize
    while ($size -gt 14) {
        $font = New-PanelFont $size -Bold
        $wide = [Windows.Forms.TextRenderer]::MeasureText($statusWord.Text, $font).Width
        $font.Dispose()
        if ($wide + $statusWord.Margin.Horizontal + $side + 4 -le $room) { break }
        $size -= 2
    }
    $font = New-PanelFont $size -Bold
    if ([Math]::Abs($statusWord.Font.Size - $font.Size) -gt 0.1) { $statusWord.Font = $font } else { $font.Dispose() }
}

function Get-PanelNeededHeight {
    $shell.PerformLayout(); $layout.PerformLayout()
    $left = 0
    foreach ($card in $leftCol.Controls) {
        $left += $card.Margin.Vertical
        if ($card -eq $logCard) { $title = $logCard.Controls[0]; $left += $logCard.Padding.Vertical + $title.Height + $title.Margin.Vertical + $receipts.Margin.Vertical + $logMin }
        else { $left += $card.Height }
    }
    $right = 0
    foreach ($card in $rightCol.Controls) { $right += $card.Margin.Vertical + $(if ($card -eq $rules) { $card.GetPreferredSize([Drawing.Size]::new($card.Width, 0)).Height } else { $card.Height }) }
    $banner = 0
    foreach ($line in $problem, $otherLine) { if ((Test-PanelShown $line) -and $line.Text) { $banner += $line.Height + $line.Margin.Vertical } }
    $top.Height + $layout.Padding.Vertical + $banner + [Math]::Max($left, $right) + $more.Height
}
function Set-PanelFit {
    $frame = $form.Height - $form.ClientSize.Height
    $area = [Windows.Forms.Screen]::FromControl($form).WorkingArea
    $want = [Math]::Min((Get-PanelNeededHeight) + $frame, $area.Height)
    if ($form.MinimumSize.Height -eq $want) { return }
    $form.MinimumSize = [Drawing.Size]::new($form.MinimumSize.Width, $want)
    if ($form.IsHandleCreated -and $form.WindowState -eq 'Normal' -and $form.Bottom -gt $area.Bottom) { $form.Top = [Math]::Max($area.Top, $area.Bottom - $form.Height) }
}
$form.Add_Resize({ Set-PanelWrapWidth })
Set-PanelWrapWidth
$timer = New-Object Windows.Forms.Timer
$timer.Interval = 250

function Step-PanelGuardBlink {
    if (!$state.guardAlarm) { return }
    $want = if ([int]([Environment]::TickCount / 500) % 2) { $theme.card } else { $theme.red }
    if ($guard.ForeColor -ne $want) { $guard.ForeColor = $want }
}
$timer.Add_Tick({ Invoke-PanelUi { Step-PanelGuardBlink; Read-PanelLiveEvents; Receive-PanelBridge; Step-PanelView; Step-PanelLaunch; Step-PanelRecover; Step-PanelRetryLaunch; Step-PanelRepair; Step-PanelChart; Step-PanelOthers; Step-PanelPinned } })
$quantity.Add_TextChanged({ if (!$script:PanelQtyAuto) { $script:PanelQtyEditedAt = [datetime]::UtcNow }; Update-PanelView })
$symbol.Add_TextChanged({ Update-PanelView })
$form.Add_FormClosing({ param($sender, $closing)
    if ($null -ne $state.task -and $state.task.kind -ceq 'send' -and !$state.task.shutdown) {
        $closing.Cancel = $true
        Add-PanelLog 'A command is being sent; wait a second before closing.'
        return
    }
    if ($CheckLayout -or $SnapshotPath -or $closing.CloseReason -ne 'UserClosing' -or !$state.statusPath) { return }
    $timer.Stop()
    try {
        foreach ($file in Get-ChildItem -LiteralPath (Split-Path $state.statusPath) -Filter 'status-*.json') {
            if ($file.BaseName -match '^status-(\d+)$' -and [int]$Matches[1] -ne $PID) {
                $otherPanel = Get-Process -Id ([int]$Matches[1]) -ErrorAction SilentlyContinue

                if ($otherPanel -and (!$otherPanel.StartTime -or $otherPanel.StartTime.ToUniversalTime() -le $file.LastWriteTimeUtc)) { return }
            }
        }
        if ($state.launch -or $state.repair -or $state.pending.Count -or $state.blocked.Count) { throw 'The panel still has unfinished tasks or commands that are not verified.' }
        $nodes = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -Property ProcessId, CommandLine -ErrorAction Stop)
        $targets = @(Get-PanelExitTargets $nodes $eventDir)
        foreach ($item in $targets) {
            $intent = @{ action = 'panel-idle-exit'; sessionId = $item.sessionId } | ConvertTo-Json -Compress
            $null = & $bridgePath -Action send -Channel $item.channel -Intent $intent
        }
        foreach ($item in $targets) {
            $proc = Get-Process -Id $item.pid -ErrorAction SilentlyContinue
            if ($proc -and !$proc.WaitForExit(6500)) { throw "$($item.channel) did not confirm its exit; the backend may still be running." }
        }
    } catch {
        $answer = [Windows.Forms.MessageBox]::Show($form, "$($_.Exception.Message)`nThe backend is not force-stopped. Close only the panel? A backend that is still running may reopen the trading window.", 'Close Trading Panel', 'YesNo', 'Warning', 'Button2')
        if ($answer -ne 'Yes') { $closing.Cancel = $true; $timer.Start() }
    }
})
try {
    Update-PanelView
    if ($CheckLayout) {
        . (Join-Path $PSScriptRoot 'panel-test-layout.ps1')
        . (Join-Path $PSScriptRoot 'panel-test-max.ps1')
    } else {
        $state.statusPath = Join-Path $root "output/price_alert/panel/status-$PID.json"
        $script:PanelLoadingPrefs = $true
        try { $saved = Read-PanelSettings $settingsPath; $state.other = $saved.other; $state.lowBuffer = $saved.lowBuffer; $state.chart.minutes = $saved.chartMinutes; $state.lastSymbol = $saved.symbol; $symbol.Text = $saved.symbol; $quantity.Text = $saved.quantity; $topmost.Checked = $saved.topmost; $privacy.Checked = $saved.privacy; $stopKind.SelectedIndex = $saved.stopBits }
        catch { Add-PanelLog 'The saved settings could not be read; using defaults.' }
        finally { $script:PanelLoadingPrefs = $false; $script:PanelQtyEditedAt = [datetime]::MinValue }
        $state.channel = Get-PanelChannel $symbol.Text.Trim().ToUpperInvariant()
        $form.Add_Shown({ Invoke-PanelUi { Connect-PanelSession }; $timer.Start() })
        if ($SnapshotPath) {

            $shot = New-Object Windows.Forms.Timer
            $shot.Interval = 15000
            $shot.Add_Tick({
                $shot.Stop()
                try {
                    $bitmap = [Drawing.Bitmap]::new($form.Width, $form.Height)
                    try { $form.DrawToBitmap($bitmap, [Drawing.Rectangle]::new(0, 0, $bitmap.Width, $bitmap.Height)); $bitmap.Save([IO.Path]::GetFullPath($SnapshotPath), [Drawing.Imaging.ImageFormat]::Png) }
                    finally { $bitmap.Dispose() }
                } catch { Add-PanelLog "Screenshot failed: $($_.Exception.Message)" }
            })
            $shot.Start()
        }
        [void]$form.ShowDialog()
    }
} finally {
    if ($state.statusPath) { Remove-Item -LiteralPath $state.statusPath -ErrorAction SilentlyContinue }
    $timer.Dispose()
    if ($null -ne $state.repair) { try { $state.repair.process.Dispose() } catch { } }
    if ($null -ne $state.task) { $state.task.shell.Dispose() }
    $state.worker.Dispose()
    if ($null -ne $state.chart.task) { try { $state.chart.task.shell.Dispose() } catch { } }
    if ($null -ne $state.chartWorker) { $state.chartWorker.Dispose() }
    $form.Dispose()
}
