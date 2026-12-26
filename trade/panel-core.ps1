$script:PanelCulture = [Globalization.CultureInfo]::InvariantCulture
$script:PanelUtf8 = [Text.UTF8Encoding]::new($false, $true)
$script:PanelRuleNames = @{ 'trailing-stop' = 'Percent trailing stop'; 'stop-one' = 'Price stop'; 'lower-low' = '3-min low stop'; 'breakout-one' = 'Breakout buy'; 'buy-one' = 'Buy'; 'close-all' = 'Sell all' }

function Convert-PanelSymbol([string]$Text) {
    $value = $Text.Trim().ToUpperInvariant()
    if ($value -cnotmatch '^[A-Z]{1,5}$') { throw 'The ticker must be 1–5 letters, e.g. SOXS.' }
    $value
}

function Convert-PanelQuantity([string]$Text) {
    $value = 0L
    if ($Text.Trim() -notmatch '^[0-9]+$' -or ![long]::TryParse($Text.Trim(), [ref]$value) -or $value -lt 1 -or $value -gt 9007199254740991L) { throw 'Shares must be a positive whole number.' }
    $value
}

function Convert-PanelPrice([string]$Text, [string]$Label) {
    $value = 0.0
    if ($Text.Trim() -notmatch '^[0-9]+(?:\.[0-9]+)?$' -or
        ![double]::TryParse($Text.Trim(), [Globalization.NumberStyles]::AllowDecimalPoint, $script:PanelCulture, [ref]$value) -or
        $value -le 0 -or [double]::IsInfinity($value)) { throw "${Label}: enter a number (e.g. 43.20)." }
    $value
}

function Format-PanelPrice($Value) {
    if ($null -eq $Value) { return '—' }
    ([double]$Value).ToString('0.00##', $script:PanelCulture)
}

function Format-PanelPnl($Status, $Position) {
    if ($null -eq $Status -or $null -eq $Position -or $Position -eq 0) { return @{ text = ''; tone = 'muted' } }
    if ($null -ne $Status.averagePrice -and $null -ne $Status.openPnl) {
        $pnl = [double]$Status.openPnl; $pct = [double]$Status.openPnlPct
        $sign = if ($pnl -gt 0) { '+' } elseif ($pnl -lt 0) { '−' } else { '' }
        $word = if ($pnl -lt 0) { 'Loss' } else { 'Gain' }
        $text = "$word $sign$([Math]::Abs($pnl).ToString('0.00', $script:PanelCulture)) ($sign$([Math]::Abs($pct).ToString('0.00', $script:PanelCulture))%)`nAvg cost $(([double]$Status.averagePrice).ToString('0.00', $script:PanelCulture))"
        return @{ text = $text; tone = $(if ($pnl -gt 0) { 'up' } elseif ($pnl -lt 0) { 'down' } else { 'muted' }) }
    }
    if ($Status.costPending) { return @{ text = $(if ([string]$Status.costPending -ceq 'waiting for broker') { 'Avg cost: waiting for broker' } else { 'Avg cost not available now' }); tone = 'muted' } }
    @{ text = ''; tone = 'muted' }
}

function Test-PanelLiveBinding($Binding, [long]$Now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) {
    $null -ne $Binding -and $Binding.mode -ceq 'live' -and $Binding.liveAuthorized -is [bool] -and $Binding.liveAuthorized -and
        ($Binding.sessionEnd -is [long] -or $Binding.sessionEnd -is [int]) -and $Binding.sessionEnd -gt $Now
}

function Test-PanelLowerLow($Binding) {
    $null -ne $Binding -and $Binding.lowerLowAvailable -is [bool] -and $Binding.lowerLowAvailable
}

function Test-PanelStopsTogether($Binding) {
    $null -ne $Binding -and $Binding.stopsTogether -is [bool] -and $Binding.stopsTogether
}

function Test-PanelFiveMinute($Binding) {
    $null -ne $Binding -and @($Binding.lowerLowMinutes) -contains 5
}

function Test-PanelLowBuffer($Binding) {
    $null -ne $Binding -and @($Binding.lowerLowBuffer) -contains 'none'
}

function Test-PanelBarSources($Binding) { $null -ne $Binding -and @($Binding.barSources) -contains 'opend' }

function Test-PanelOrderRoutes($Binding) { $null -ne $Binding -and @($Binding.orderRoutes) -contains 'auto' }

function Test-PanelMaxBuy($Binding) { $null -ne $Binding -and $Binding.maxBuy -is [bool] -and $Binding.maxBuy -and $Binding.maxBuyFixedLimit -is [bool] -and $Binding.maxBuyFixedLimit }

function Convert-PanelFixedPrice([string]$Text) {
    $t = $Text.Trim()
    if (!$t) { throw 'Max needs a limit price first (the order price; the order rests at this price)' }
    $value = 0.0
    try { $value = Convert-PanelPrice $t 'Limit price' } catch { throw 'Invalid limit price (enter a number, e.g. 43.20)' }
    if ($value -gt 100000) { throw 'Invalid limit price (enter a number, e.g. 43.20)' }
    $places = if ($t.Contains('.')) { $t.Length - $t.IndexOf('.') - 1 } else { 0 }
    $allowed = if ($value -ge 1) { 2 } else { 4 }
    if ($places -gt $allowed) { throw "Limit $t has the wrong number of decimals: at most 2 from 1 USD up, at most 4 below 1 USD" }
    [decimal]::Parse($t, $script:PanelCulture)
}

function Get-PanelMaxBuy($Binding, $Status, [string]$Limit) {
    $none = { param($why) @{ quantity = $null; reason = $why } }
    if (!(Test-PanelMaxBuy $Binding)) { return & $none 'The running backend is an old version without fixed-price Max (when flat, click "Restart" to load the new version)' }
    try { $price = Convert-PanelFixedPrice $Limit } catch { return & $none ([string]$_.Exception.Message) }
    if ($null -eq $Status -or $null -eq $Status.maxBuy) { return & $none 'The backend has not reported available funds yet; wait a few seconds' }
    if ([string]$Status.orderRoute -cne 'api') { return & $none 'Now on the web channel (overnight session, or API temporarily unavailable); fixed-price Max only uses the Schwab API' }
    $max = $Status.maxBuy
    if ($null -eq $max.funds) { return & $none $(if ($max.reason) { [string]$max.reason } else { 'The backend did not report available funds' }) }
    $value = $null
    try { $value = [Math]::Floor([decimal]$max.funds / $price) } catch { return & $none 'The available funds reported by the backend are unreadable' }
    if ($value -lt 1 -or $value -gt 9007199254740991) { return & $none 'Not enough available cash to buy 1 share at this limit price' }
    @{ quantity = [long]$value; price = $price; reason = '' }
}

$script:PanelSourceNames = @{ auto = 'Auto'; tradingview = 'TradingView'; opend = 'OpenD'; schwab = 'Schwab bars'; trades = 'Built from Schwab trades'; none = 'None' }
function Get-PanelSourceName([string]$Source) {
    $parts = @($Source -split '\+' | Where-Object { $_ -and $_ -cne 'none' })
    $names = @(foreach ($p in $parts) { if ($script:PanelSourceNames.ContainsKey($p)) { $script:PanelSourceNames[$p] } else { $p } })
    if ($parts.Count -gt 1 -and $parts[-1] -ceq 'trades') { "$($names[0]) (last minute or two filled in from trade prices)" } else { $names -join ' + ' }
}

function Get-PanelBufferName($Buffer) { if ([string]$Buffer -ceq 'none') { 'At the low' } else { 'Buffer below the low' } }

function Get-PanelLowName($Minutes) { "$(if ([int]$Minutes -eq 5) { 5 } else { 3 })-min low" }

function New-PanelIntent($Binding, [string]$Symbol, [string]$Action, [string]$Quantity, [string]$Threshold, [string]$Limit, [string]$Minutes,
    [string]$StopKind = 'none', [string]$StopPrice = '', [int]$LowMinutes = 3, [string]$LowBuffer = 'atr', [string]$Source = '', [bool]$Max = $false) {
    if ($LowBuffer -cnotin 'atr', 'none') { throw 'Unknown low-stop level.' }
    $bufferOk = Test-PanelLowBuffer $Binding
    $needsBuffer = $Action -ceq 'lower-low' -or ($Action -in 'buy-one', 'breakout-one' -and $StopKind -match 'lower|both')
    if ($needsBuffer -and $LowBuffer -ceq 'none' -and !$bufferOk) { throw 'The running backend is an old version; its low stop can only keep a buffer. Click "Restart" below to load the new version, then try again.' }
    $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $symbolChecked = Convert-PanelSymbol $Symbol
    if (!(Test-PanelLiveBinding $Binding $now)) { throw 'Not ready yet; wait a moment or click "Restart".' }
    if ($Binding.symbol -cne $symbolChecked -or $Binding.sessionId -cnotmatch '^[A-Za-z0-9_-]{1,64}$') { throw "Currently connected to $($Binding.symbol). To trade $symbolChecked, press Enter in the ticker box to switch first." }
    $intent = [ordered]@{ id = [guid]::NewGuid().ToString('N'); sessionId = $Binding.sessionId; symbol = $symbolChecked; mode = 'live'; action = $Action }
    switch -CaseSensitive ($Action) {
        'buy-one' { $intent.quantity = Convert-PanelQuantity $Quantity }
        'close-all' {}
        'cancel' {}
        'repair' {}
        'order-route' {
            if (!(Test-PanelOrderRoutes $Binding)) { throw 'The running backend is an old version and cannot change the order route. When flat, click "Restart" to load the new version.' }
            if ($Source -cnotin 'auto', 'web') { throw 'Unknown order route.' }
            $intent.route = $Source
        }
        'bar-source' {
            if (!(Test-PanelBarSources $Binding)) { throw 'The running backend is an old version and cannot change the source of candles. When flat, click "Restart" to load the new version.' }
            if ($Source -cnotin @($Binding.barSources)) { throw 'Unknown source of candles.' }
            $intent.source = $Source
        }
        'trailing-stop' { $intent.percent = Convert-PanelPrice $Threshold 'Trailing percentage'; if($intent.percent -ge 100) { throw 'The trailing percentage must be greater than 0 and less than 100' } }
        'stop-one' { $intent.threshold = Convert-PanelPrice $Threshold 'Stop price' }
        'breakout-one' { $intent.threshold = Convert-PanelPrice $Threshold 'Breakout price'; $intent.quantity = Convert-PanelQuantity $Quantity }
        'lower-low' {
            if (!(Test-PanelLowerLow $Binding)) { throw 'This executor version does not support the 3-min low stop.' }
            if ($LowMinutes -eq 5) {
                if (!(Test-PanelFiveMinute $Binding)) { throw 'The running backend is an old version without the 5-min low stop. Click "Restart" below to load the new version, then try again.' }
                $intent.minutes = 5
            }
            if ($bufferOk) { $intent.buffer = $LowBuffer }
        }
        default { throw 'Unknown action.' }
    }

    if ($Max) {
        if ($Action -cne 'buy-one') { throw 'Max only works with a plain buy; enter the share count by hand for this action.' }
        if (!(Test-PanelMaxBuy $Binding)) { throw 'The running backend is an old version without fixed-price Max. When flat, click "Restart" to load the new version, or enter the share count by hand.' }
        try { [void](Convert-PanelFixedPrice $Limit) } catch { throw "Max order not placed: $($_.Exception.Message)" }
        $intent.max = $true
    }

    $ruleExpiry = [long]$Binding.sessionEnd
    if ($Minutes.Trim()) {
        $value = 0
        if ($Minutes.Trim() -notmatch '^[0-9]+$' -or ![int]::TryParse($Minutes.Trim(), [ref]$value) -or $value -lt 1) { throw '"Watch for how many minutes" must be a positive whole number, or left blank.' }
        $ruleExpiry = [Math]::Min($now + 60000L * $value, [long]$Binding.sessionEnd)
    }
    $intent.expiresAt = if ($Action -in 'stop-one', 'trailing-stop', 'lower-low', 'breakout-one') { $ruleExpiry } else { [Math]::Min($now + 30000L, [long]$Binding.sessionEnd) }

    if ($Limit.Trim() -and $Action -cnotin 'cancel', 'repair', 'bar-source', 'order-route') {
        $intent.limit = Convert-PanelPrice $Limit 'Limit protection'
        if ($Action -ceq 'breakout-one' -and $intent.limit -lt $intent.threshold) { throw 'The highest buy price cannot be below the breakout price.' }
    }
    if ($Action -in 'buy-one', 'breakout-one' -and $StopKind -cne 'none') {
        $stop = [ordered]@{ id = [guid]::NewGuid().ToString('N'); expiresAt = $ruleExpiry }
        $five = $StopKind -cin 'lower5', 'both5'
        if ($five) {
            if (!(Test-PanelFiveMinute $Binding)) { throw 'The running backend is an old version without the 5-min low stop. Click "Restart" below to load the new version, then try again.' }
            $StopKind = $StopKind.Substring(0, $StopKind.Length - 1)
        }
        switch -CaseSensitive ($StopKind) {
            'price' {
                $stop.action = 'stop-one'; $stop.threshold = Convert-PanelPrice $StopPrice 'Stop price after buying'
                if ($Action -ceq 'breakout-one' -and $stop.threshold -ge $intent.threshold) { throw 'The stop price must be below the breakout price.' }
            }
            'lower' {
                if (!(Test-PanelLowerLow $Binding)) { throw 'This executor version does not support the 3-min low stop.' }
                $stop.action = 'lower-low'
            }
            'both' {
                if (!(Test-PanelLowerLow $Binding)) { throw 'This executor version does not support the 3-min low stop.' }
                if (!(Test-PanelStopsTogether $Binding)) { throw 'The running backend is an old version and cannot set both stops together. Click "Restart" below to load the new version, then try again.' }
                $stop.action = 'lower-low'; $stop.threshold = Convert-PanelPrice $StopPrice 'Stop price after buying'
                if ($Action -ceq 'breakout-one' -and $stop.threshold -ge $intent.threshold) { throw 'The stop price must be below the breakout price.' }
            }
            default { throw 'Unknown stop type.' }
        }
        if ($five) { $stop.minutes = 5 }
        if ($stop.action -ceq 'lower-low' -and $bufferOk) { $stop.buffer = $LowBuffer }
        $intent.stopAfter = $stop
    }
    $intent
}

function Resolve-PanelBinding($Ping, $Ready, $Bridge, [string]$Symbol) {
    if ($null -eq $Ping -or $null -eq $Ready -or $null -eq $Bridge -or
        $Ping.sessionId -isnot [string] -or $Ping.sessionId -cnotmatch '^[A-Za-z0-9_-]{1,64}$' -or
        $Ping.pid -isnot [int] -or $Ping.pid -le 0 -or
        $Ready.event -cne 'ready' -or $Bridge.event -cne 'bridgeReady' -or
        $Ready.sessionId -cne $Ping.sessionId -or $Bridge.sessionId -cne $Ping.sessionId -or
        $Ready.pid -ne $Ping.pid -or $Bridge.pid -ne $Ping.pid) {
        throw 'The executor is not fully ready yet.'
    }
    if (!(Test-PanelLiveBinding $Ready)) { throw 'The executor''s session has ended.' }
    if ($Ready.symbol -isnot [string] -or $Ready.symbol -cne (Convert-PanelSymbol $Symbol)) { throw "The executor is currently connected to $($Ready.symbol)." }
    $Ready
}

function Hide-PanelPrivate([string]$Text) {
    if (!$Text) { return $Text }
    $Text = $Text -replace '\b(Gain|Loss) [+−-]?[0-9][0-9.,]* \(([^)]*)\)', '$1 $2'
    $Text = $Text -replace '(This trade (?:gained|lost|broke even)) [+−-]?[0-9][0-9.,]* USD \(([^)]*)\)', '$1 $2'

    $Text = $Text -replace '(?i)[0-9][0-9,]*(\s*)shares?', '*$1shares'
    $Text = $Text -replace '\$[0-9][0-9,]*(?:\.[0-9]+)?', '$*'
    $Text -replace '\*+[0-9]{3,4}', '*'
}

function Format-PanelMoney($Value) { '$' + ([double]$Value).ToString('N2', [Globalization.CultureInfo]::InvariantCulture) }

function Get-PanelRecentSymbols([string]$Path, [string]$Current, [string]$Other, [int]$Max = 2) {
    $list = @()
    try { if ([IO.File]::Exists($Path)) { $list = @(([IO.File]::ReadAllText($Path, $script:PanelUtf8) | ConvertFrom-Json).symbols) } } catch { }
    @($list | Where-Object { $_ -is [string] -and $_ -cmatch '^[A-Z]{1,5}$' -and $_ -cne $Current -and $_ -cne $Other } | Select-Object -First $Max)
}

function Read-PanelSettings([string]$Path) {
    $settings = @{ symbol = 'SOXS'; quantity = 10L; topmost = $false; other = ''; lowBuffer = 'atr'; chartMinutes = 1; privacy = $false; stopBits = 0 }
    if (![IO.File]::Exists($Path)) { return $settings }
    $saved = [IO.File]::ReadAllText($Path, $script:PanelUtf8) | ConvertFrom-Json -ErrorAction Stop
    $settings.symbol = Convert-PanelSymbol ([string]$saved.symbol)
    $settings.quantity = Convert-PanelQuantity ([string]$saved.quantity)
    $settings.topmost = $saved.topmost -eq $true
    $settings.privacy = $saved.privacy -eq $true
    if ($saved.other -is [string] -and $saved.other -cmatch '^[A-Z]{1,5}$') { $settings.other = $saved.other }
    if ($saved.lowBuffer -ceq 'none') { $settings.lowBuffer = 'none' }
    if ($saved.chartMinutes -in 1, 3, 5) { $settings.chartMinutes = [int]$saved.chartMinutes }

    if ($saved.stopBits -is [ValueType] -and [int]$saved.stopBits -in 1, 2, 3, 4, 5) { $settings.stopBits = [int]$saved.stopBits }
    $settings
}

function Write-PanelJson([string]$Path, [string]$Json) {
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Path))
    $temp = "$Path.$([guid]::NewGuid().ToString('N')).tmp"
    try {
        [IO.File]::WriteAllText($temp, $Json, $script:PanelUtf8)
        if ([IO.File]::Exists($Path)) { [IO.File]::Replace($temp, $Path, [NullString]::Value) }
        else { [IO.File]::Move($temp, $Path) }
    } finally { if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) } }
}

function Save-PanelSettings([string]$Path, [string]$Symbol, [string]$Quantity, [bool]$Topmost = $false, [string]$Other = '', [string]$LowBuffer = 'atr', [int]$ChartMinutes = 1, [bool]$Privacy = $false, [int]$StopBits = 0) {
    $saved = [ordered]@{ symbol = Convert-PanelSymbol $Symbol; quantity = Convert-PanelQuantity $Quantity; topmost = $Topmost }
    if ($Privacy) { $saved.privacy = $true }
    if ($StopBits -in 1, 2, 3, 4, 5) { $saved.stopBits = $StopBits }
    if ($Other -cmatch '^[A-Z]{1,5}$') { $saved.other = $Other }
    if ($LowBuffer -ceq 'none') { $saved.lowBuffer = 'none' }
    if ($ChartMinutes -in 3, 5) { $saved.chartMinutes = $ChartMinutes }
    Write-PanelJson $Path ($saved | ConvertTo-Json -Compress)
    $saved
}

function Get-PanelOtherSymbol([string]$Current, [string]$Previous) {
    if ($Previous -cmatch '^[A-Z]{1,5}$' -and $Previous -cne $Current) { return $Previous }
    $pinned = @(Get-PanelPinnedSymbols)
    if ($pinned -ccontains $Current) { foreach ($p in $pinned) { if ($p -cne $Current) { return $p } } }
    switch -CaseSensitive ($Current) { 'SOXL' { return 'SOXS' } 'SOXS' { return 'SOXL' } }
    ''
}

$script:PanelPinnedPath = Join-Path $PSScriptRoot 'pinned-symbols.json'
$script:PanelPinned = $null
function Get-PanelPinnedSymbols {
    if ($null -eq $script:PanelPinned) {
        $script:PanelPinned = @()
        try { $script:PanelPinned = @(@(([IO.File]::ReadAllText($script:PanelPinnedPath, $script:PanelUtf8) | ConvertFrom-Json).pinned) | Where-Object { $_ -is [string] -and $_ -cmatch '^[A-Z]{1,5}$' }) } catch { }
    }
    $script:PanelPinned
}

function Get-PanelChannel([string]$Symbol) { if (@(Get-PanelPinnedSymbols) -ccontains $Symbol) { $Symbol.ToLowerInvariant() } else { 'trade' } }

function Read-PanelOtherStatus([string]$Path, [long]$Now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) {
    if (![IO.File]::Exists($Path)) { return $null }
    try { $status = [IO.File]::ReadAllText($Path, $script:PanelUtf8) | ConvertFrom-Json -ErrorAction Stop } catch { return $null }
    if ($null -eq $status.at -or ($Now - [long]$status.at) -gt 10000) { return $null }
    $status
}

function Get-PanelExitTargets($Nodes, [string]$Dir) {
    $targets = @()
    foreach ($ch in @('trade') + @(Get-PanelPinnedSymbols | ForEach-Object { $_.ToLowerInvariant() })) {
        $wrappers = @($Nodes | Where-Object { $_.CommandLine -match "resident-local\.cjs`"?\s+$ch\s+--resident\s" })
        $s = Read-PanelOtherStatus (Join-Path $Dir "$ch.status.json")
        if (!$wrappers.Count -and !$s) { continue }
        if ($wrappers.Count -ne 1 -or !$s -or $s.pid -ne $wrappers[0].ProcessId -or $s.sessionId -cnotmatch '^[0-9a-f-]{36}$') { throw "${ch}: backend identity or heartbeat not confirmed." }
        if ($null -eq $s.panelIdle) { throw "${ch}: still on an old backend; when idle, restart each channel first." }
        if ($s.panelIdle -isnot [bool] -or !$s.panelIdle) { throw "${ch}: has a position, an open order, a waiting rule or a state that is not verified yet." }
        $targets += @{ channel = $ch; pid = $s.pid; sessionId = $s.sessionId }
    }
    $targets
}

function Format-PanelOtherLine($Status, [bool]$Privacy = $false) {
    if ($null -eq $Status -or [string]$Status.symbol -cnotmatch '^[A-Z]{1,5}$') { return '' }
    $parts = @()
    if ($null -ne $Status.positionQuantity -and [long]$Status.positionQuantity -gt 0) { $parts += "$([long]$Status.positionQuantity) shares" }
    $r = $Status.rule
    if ($null -ne $r -and $r.action) {
        $what = switch -CaseSensitive ([string]$r.action) {
            'stop-one' { "Price stop $(Format-PanelPrice $r.threshold)" }
            'lower-low' { "$(Get-PanelLowName $r.minutes)$(if ($null -ne $r.reference) { " $(Format-PanelPrice $r.reference)" })$(if ($null -ne $r.threshold) { " + price stop $(Format-PanelPrice $r.threshold)" })" }
            'trailing-stop' { "Trailing stop $($r.trailing.percent)%$(if ($null -ne $r.trailing.level) { " $(Format-PanelPrice $r.trailing.level)" })" }
            'breakout-one' { "Breakout buy $(Format-PanelPrice $r.threshold)" }
            default { [string]$r.action }
        }
        $parts += "$what$(if ($r.triggered -eq $true) { ' (triggered)' })"
    }
    if (!$parts.Count) { return '' }
    $text = "$($Status.symbol) $($parts -join ' · ')"
    if ($Privacy) { Hide-PanelPrivate $text } else { $text }
}

function Get-PanelLastQuantity([string]$Path, [string]$Symbol) {
    try { $n = ([IO.File]::ReadAllText($Path, $script:PanelUtf8) | ConvertFrom-Json).symbols.$Symbol } catch { return $null }
    if ($n -is [ValueType] -and [long]$n -ge 1 -and [long]$n -le 100000 -and [long]$n -eq [double]$n) { [long]$n } else { $null }
}

function Select-PanelCurrentRows($Rows) {
    $rows = @($Rows)
    $from = 0
    for ($i = 0; $i -lt $rows.Count; $i++) { if ($rows[$i].event -ceq 'ready') { $from = $i } }
    if ($rows.Count) { @($rows[$from..($rows.Count - 1)]) } else { @() }
}

function Select-PanelStaleExecutor($Processes, $Records, [string]$Pipe, [datetime]$NowUtc, [bool]$PipeGone) {
    $asked = @{}
    foreach ($r in $Records) {
        if ($null -eq $r.pid) { continue }
        if ($r.event -ceq 'shutdownRequested') { $asked[[int]$r.pid] = [datetime]::Parse([string]$r.loggedAt, [Globalization.CultureInfo]::InvariantCulture, 'RoundtripKind').ToUniversalTime() }
        elseif ($r.event -ceq 'serviceStopped') { $asked.Remove([int]$r.pid) }
    }
    $kill = @(); $wait = $false
    foreach ($p in $Processes) {
        if ($p.Name -ine 'node.exe' -or [string]$p.CommandLine -notmatch "resident-local\.cjs`"?\s+$([regex]::Escape($Pipe))\s+--resident\s") { continue }
        $id = [int]$p.ProcessId
        $born = ([datetime]$p.CreationDate).ToUniversalTime()
        if ($asked.ContainsKey($id) -and $asked[$id] -ge $born) {
            if (($NowUtc - $asked[$id]).TotalSeconds -ge 6) { $kill += $id } else { $wait = $true }
        } elseif ($PipeGone -and ($NowUtc - $born).TotalSeconds -gt 100) { $kill += $id }
    }
    @{ kill = $kill; wait = $wait }
}

function Get-PanelProcessTree($Processes, [int]$RootId) {
    $tree = @($Processes | Where-Object { [int]$_.ProcessId -eq $RootId })
    for ($i = 0; $i -lt $tree.Count; $i++) {
        $parent = $tree[$i]
        $tree += @($Processes | Where-Object { [int]$_.ParentProcessId -eq [int]$parent.ProcessId -and [datetime]$_.CreationDate -ge [datetime]$parent.CreationDate })
    }
    @($tree | ForEach-Object { [int]$_.ProcessId })
}

function Read-PanelEvents([string]$Path, [long]$Offset, [switch]$Tolerant) {
    if (![IO.File]::Exists($Path)) {
        if ($Offset -ne 0) { throw 'The event log has disappeared.' }
        return @{ offset = 0L; records = @(); bad = 0 }
    }
    $stream = [IO.File]::Open($Path, 'Open', 'Read', 'ReadWrite')
    try {
        if ($stream.Length -lt $Offset) { throw 'The event log was replaced.' }
        $remaining = $stream.Length - $Offset
        if ($remaining -gt 64MB) { throw 'The event log is too large.' }
        if ($remaining -eq 0) { return @{ offset = $Offset; records = @(); bad = 0 } }
        $stream.Position = $Offset
        $reader = [IO.BinaryReader]::new($stream)
        try { $bytes = $reader.ReadBytes([int]$remaining) } finally { $reader.Dispose() }
        $last = [Array]::LastIndexOf($bytes, [byte]10)
        if ($last -lt 0) { return @{ offset = $Offset; records = @(); bad = 0 } }
        $bad = 0
        $records = @(foreach ($line in ($script:PanelUtf8.GetString($bytes, 0, $last + 1) -split "`n")) {
            if (!$line.Trim()) { continue }
            if ($Tolerant) { try { ConvertFrom-Json -InputObject $line -ErrorAction Stop } catch { $bad++ } }
            else { ConvertFrom-Json -InputObject $line -ErrorAction Stop }
        })
        @{ offset = $Offset + $last + 1; records = $records; bad = $bad }
    } finally { $stream.Dispose() }
}

function Read-PanelStatus([string]$Path, $Binding, [long]$Now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) {
    if ($null -eq $Binding -or ![IO.File]::Exists($Path)) { return $null }
    try { $status = [IO.File]::ReadAllText($Path, $script:PanelUtf8) | ConvertFrom-Json -ErrorAction Stop } catch { return $null }
    if ($status.sessionId -cne $Binding.sessionId -or $status.pid -ne $Binding.pid -or $status.symbol -cne $Binding.symbol -or
        $null -eq $status.at -or ($Now - [long]$status.at) -gt 10000) { return $null }
    $status
}

function Get-PanelRetryMinutes([int]$Failures) { if ($Failures -le 1) { 1 } elseif ($Failures -eq 2) { 2 } else { 5 } }

function Test-PanelLoggedOut($Page) { [string]$Page -match 'logged out' }

function Convert-PanelPageProblem([string]$Page) {
    $map = [ordered]@{
        'account identity mismatch' = 'the account was switched'
        'page data frozen' = 'its data is stuck (quotes on the page are not moving); the backend is reloading it'
        'reload unconfirmed' = 'a reload was sent but is not confirmed complete (Schwab API orders work as usual)'
        'positions table not proven loaded' = 'the positions table has not loaded yet'
        'positions unavailable or filtered' = 'the positions table is not showing all positions'
        'unverified live trading mode' = 'not in live trading mode'
        'unverified order book|unverified zero-fill order book' = 'the order activity section is unreadable'
        'working orders' = 'open orders cannot be counted in the order book'
        'CDP|transport unavailable' = 'lost connection to the backend'
    }
    foreach ($pattern in $map.Keys) { if ($Page -match $pattern) { return $map[$pattern] } }
    $Page
}

function Test-PanelDeliveryClaimed($Status, [string]$Id) {
    if (!$Id -or $null -eq $Status -or $null -eq $Status.delivery -or $null -eq $Status.delivery.records) { return $false }
    foreach ($item in $Status.delivery.records.PSObject.Properties) {
        $record = $item.Value
        if ($null -eq $record) { continue }
        if ([string]$record.id -ceq $Id -or @($record.editIds) -ccontains $Id) { return $true }
    }
    $false
}

function Format-PanelPositionText($Position, $PositionStatus) {
    if ($null -eq $Position) { return '' }
    $n = [long]$Position
    if ($n -gt 0) { return "Position $n shares$(if ([string]$PositionStatus -ceq 'api-held') { ' (per API)' })" }
    if ($n -lt 0) { return "Short $(-$n) shares" }
    'Flat'
}

function Get-PanelRuleNotes($Rule) {
    if ($null -eq $Rule) { return }
    if ($Rule.waitingBars -eq $true) {
        $text = if ($null -ne $Rule.threshold) { 'Low stop is waiting for candles; the price stop works as usual' } else { 'Low stop is waiting for candles (it resumes by itself once candles return; the low-stop part is not active right now)' }
        @{ text = $text; tone = 'warn' }
    }
    if ($Rule.flatStandby -eq $true) { @{ text = $(if ($Rule.standby) { [string]$Rule.standby } else { 'Flat standby' }); tone = 'idle' } }
}

function Format-PanelRestartNote($Restarting, [datetime]$NowUtc = [datetime]::UtcNow) {
    $left = [int][Math]::Ceiling(($Restarting.until - $NowUtc).TotalSeconds)
    $when = if ($left -gt 0) { "$left s to go, attempt $($Restarting.attempt)" } else { "attempt $($Restarting.attempt), starting…" }
    $why = if ($Restarting.reason) { " ($((Convert-PanelReason ([string]$Restarting.reason)).TrimEnd('.')))" } else { '' }
    "The backend is auto-restarting ($when): the executor exited$why; the supervisor brings it back up, re-reads the position and open orders from the broker, and restores untriggered stops from the saved record. No orders can be placed meanwhile."
}

function Format-PanelBlindLine([string]$Symbol, $Minutes, [string]$BackupPrice, $ChartFix) {
    $hint = if ($null -ne $ChartFix -and $ChartFix.hint) { ([string]$ChartFix.hint).TrimEnd('.') } else { 'If it is not back within a minute, click "Repair" below' }
    if ($BackupPrice) { return "Cannot read $Symbol candles right now; the $(Get-PanelLowName $Minutes) part is not working (price stop $BackupPrice works as usual). $hint." }
    "Cannot read $Symbol candles right now; this stop is not working (this layer of protection is off). $hint."
}

function Get-PanelChartRepairRoute([bool]$SentToBackend, $BackendRunning) {
    if ($SentToBackend) { return 'backend' }
    if ($null -eq $BackendRunning) { return 'unknown' }
    if ($BackendRunning) { return 'skip' }
    'direct'
}

function Test-PanelBackendProcess($Processes) {
    if ($null -eq $Processes) { return $null }
    $blind = $false
    foreach ($item in @($Processes)) {
        if ([string]::IsNullOrWhiteSpace([string]$item.CommandLine)) { $blind = $true; continue }
        if ([string]$item.CommandLine -match '(resident-local|page-resident)\.cjs') { return $true }
    }
    if ($blind) { return $null }
    $false
}

$script:PanelChartRepairWaitSeconds = 320

function Convert-PanelRepairOutput([string]$Text, [bool]$Quiet = $false) {
    $row = $null
    foreach ($line in @($Text -split "`n")) { if ($line.Trim().StartsWith('{')) { try { $row = ConvertFrom-Json -InputObject $line.Trim() -ErrorAction Stop } catch { } } }
    if ($null -eq $row) { return @('The TradingView chart repair returned no result') }
    $lines = @(foreach ($item in @($row.done)) { if ($item) { [string]$item } })
    if ($row.ok -ne $true) { $lines += "TradingView chart not repaired: $($row.error)" }
    elseif (!$lines.Count -and !$Quiet) { $lines += 'TradingView chart is OK' }
    $lines
}

function Convert-PanelReason([string]$Text) {
    if (!$Text) { return '' }
    $map = [ordered]@{
        'less than \$2000 equity' = 'Account equity is below $2000, so orders are limited to cash in the account (too many shares, or not enough money for the reserve a market order needs)'
        'no long position to sell' = 'No shares available to sell'
        'position unreadable' = 'The position is unreadable; did not buy'
        'short position prevents buy' = 'Currently short; did not buy'
        'position does not permit a buy' = 'Not currently flat; did not buy'
        'working orders or account history unverified' = 'This symbol still has unfilled orders at the broker (or the orders section is unreadable), so no order was placed'
        'working orders hidden' = 'The account has other open orders and the order book is not on the open-orders tab, so this symbol''s orders cannot be counted (the backend switches the tab by itself; click again)'
        'working orders unreadable' = 'The number of order rows does not match the open-order count, so this symbol''s orders cannot be told apart; no order was placed'
        'working orders tab unavailable|working order filter unavailable' = 'The order book cannot switch to the open-orders tab, so this symbol''s open orders cannot be counted'
        'another working order' = 'Another open order is ticked in the order book and cannot be unticked, so nothing was cancelled'
        'position/working orders changed' = 'The position or open orders changed while placing the order; stopped'
        'logged out' = 'thinkorswim is logged out: sign in again in the thinkorswim tab of the dedicated Chrome; the backend reconnects by itself afterwards'
        'wrong tab/symbol' = 'The trading page is not on this symbol (it was switched away)'
        'account identity mismatch' = 'The account on the trading page was switched'
        'page data frozen' = 'The trading page data is stuck (quotes on the page are not moving); reloading'
        'reload unconfirmed' = 'The trading page reload was sent but is not confirmed complete, so new web-route rules and orders are not accepted now (Schwab API ones work as usual; the backend keeps checking and resumes by itself once confirmed; if this lasts, check the trading page)'
        'positions unavailable or filtered' = 'The positions table on the trading page is not showing all positions'
        'positions table not proven loaded' = 'The positions table on the trading page has not loaded yet'
        'unverified live trading mode' = 'The trading page is not in live trading mode'
        'unverified order book|unverified zero-fill order book' = 'The order activity section of the trading page is unreadable (try expanding it)'
        'send window elapsed' = 'Could not complete the order within 20 seconds'
        'review price is outside the limit protection' = 'The broker''s price is outside your limit protection'
        'final review mismatch|draft mismatch|armed draft changed' = 'The review page does not match the intended order; stopped'
        'existing draft cannot be deleted|existing draft was not removed' = 'An old draft on the page cannot be deleted'
        'side unavailable' = 'Buy / Sell buttons not found on the page'
        'review unavailable|review failed|review disappeared' = 'The page''s "Review order" button did not respond'
        '^Order Type|^Time in Force|^(?-i:LIMIT|MARKET|Day)\b|^GTC' = '"Order type / Time in force" was not set on the ticket (the page did not respond)'
        '^quantity' = 'The share count was not entered on the ticket (the page did not respond)'
        'quote unavailable' = 'No quote available'
        'CDP|transport unavailable' = 'Lost connection to the trading page'
        'expired' = 'Expired'
        'invalid threshold' = 'Invalid trigger price'
        'invalid quantity' = 'Invalid share count'
        'pinned symbol mismatch' = 'The symbol does not match the executor'
        'limit protection cannot be merged' = 'A stop is already watching; the one being added cannot carry its own limit protection: clear the limit protection under "More" and try again'
        'an order outcome is unknown' = 'One order has an unknown outcome'
        'executor restarting' = 'The backend is auto-restarting (the executor just exited and the supervisor is bringing it back); this was not executed; try again once it is back'
        'executor busy starting|executor switching symbols' = 'The backend is starting or switching symbols'
        'switch unsupported' = 'This backend cannot switch symbols in place'
        'invalid symbol' = 'Invalid ticker'
    }
    foreach ($pattern in $map.Keys) { if ($Text -match $pattern) { return $map[$pattern] } }
    $Text
}

function Get-PanelRuleText($Operation) {
    $low = Get-PanelLowName $Operation.minutes
    switch -CaseSensitive ($Operation.action) {
        'trailing-stop' { 'Percent trailing stop' }
        'stop-one' { "Price stop: sell all below $(Format-PanelPrice $Operation.threshold)" }
        'lower-low' {

            if ($null -ne $Operation.threshold) {
                if ($null -ne $Operation.reference) { "Low stop + price stop: sell all below $($low -replace ' low', '') low $(Format-PanelPrice $Operation.reference) or $(Format-PanelPrice $Operation.threshold)" }
                else { "Low stop + price stop: sell all below $(Format-PanelPrice $Operation.threshold) ($($low -replace ' low', '') low still awaiting confirmation)" }
            }
            else {
                $how = if ([string]$Operation.buffer -ceq 'none') { ' (at the low)' } else { '' }
                if ($null -ne $Operation.reference) { "${low} stop${how}: sell all below $(Format-PanelPrice $Operation.reference)" } else { "${low} stop${how}: waiting for a confirmed low" }
            }
        }
        'breakout-one' { "Breakout buy: above $(Format-PanelPrice $Operation.threshold), buy $($Operation.quantity) shares" }
        'buy-one' { "Buy $($Operation.quantity) shares" }
        'close-all' { 'Sell all' }
        default { [string]$Operation.action }
    }
}

function Format-PanelOperation($Operation, [bool]$ConnectionUnknown) {
    $phase = if ($ConnectionUnknown) { 'Executor lost; status unknown' } else {
        switch -CaseSensitive ($Operation.phase) {
            'delivery' { 'Sending…' }
            'received' { if ($Operation.action -in 'stop-one', 'trailing-stop', 'lower-low', 'breakout-one') { 'Watching' } else { 'Placing order…' } }
            'signal' { 'Triggered; placing order' }
            'dispatched' { 'Sent; waiting for fill' }
            'resting' { 'Buy order resting unfilled; still watching (the stop arms after the fill)' }
            'verified' { 'Filled' }
            'reconcile' { 'Sent, but no fill confirmed: check open orders and position at the broker' }
            default { 'No response received; status unknown' }
        }
    }
    "$($Operation.symbol)  $(Get-PanelRuleText $Operation)  ·  $phase"
}

function Format-PanelEvent($Event, $Operation) {
    $action = if ($Event.action) { [string]$Event.action } elseif ($Operation) { [string]$Operation.action } else { '' }
    $lowMinutes = if ($null -ne $Event.minutes) { $Event.minutes } elseif ($Operation -and $null -ne $Operation.minutes) { $Operation.minutes } else { 3 }
    $low = Get-PanelLowName $lowMinutes
    $name = if ($action -ceq 'lower-low') { "${low} stop" } elseif ($script:PanelRuleNames.ContainsKey($action)) { $script:PanelRuleNames[$action] } else { $action }
    $shares = if ($Event.quantity) { " $($Event.quantity) shares" } elseif ($Operation -and $Operation.quantity) { " $($Operation.quantity) shares" } else { '' }
    switch -CaseSensitive ($Event.event) {
        'ready' { return $null }
        'bridgeReady' { return $null }
        'serviceStopped' { return 'The executor has exited' }
        'forcedStop' { return 'The executor did not exit by itself and was force-stopped' }
        'chase' { return [string]$Event.message }
        'unfilled' { return [string]$Event.message }
        'pending' { return [string]$Event.message }
        'brokerRejected' {
            $type = if ($Event.orderType -ceq 'market') { 'market order' } elseif ($Event.limit) { "limit $(Format-PanelPrice $Event.limit)" } else { 'limit order' }
            return "Broker rejected the order ($type): $(Convert-PanelReason $Event.reason)$(if ($Event.retry -eq $true) { '. Resending as a limit order' })"
        }
        'carried' { return [string]$Event.message }
        'carrySkipped' { return [string]$Event.message }
        'carryFailed' { return [string]$Event.message }

        'executorRestarting' { if ($Event.message) { return [string]$Event.message }; return "The executor exited unexpectedly; the backend is auto-restarting ($([int]([double]$Event.delayMs / 1000)) s to go, attempt $($Event.attempt))" }
        'carryRetry' { if ($Event.message) { return [string]$Event.message }; return 'The stop is not carried over yet; retrying in 1 minute' }
        'carryMended' { if ($Event.message) { return [string]$Event.message }; return 'The stop was restored' }
        'carryRetryStopped' { if ($Event.message) { return [string]$Event.message }; return 'No longer auto-retrying to restore the stop' }
        'sessionWait' { if ($Event.message) { return [string]$Event.message }; return 'The session has ended but an order is still executing: the rollover waits for it to finish' }
        'barsReady' { if ($Event.message) { return [string]$Event.message }; return 'The candles are back; the low stop is now active' }
        'positionApi' { return $null }
        'shutdownRequested' { return $null }
        'received' {
            if ($action -in 'stop-one', 'trailing-stop', 'lower-low', 'breakout-one') { return "Now watching: $(Get-PanelRuleText @{ action = $action; threshold = $Event.threshold; quantity = $Event.quantity; minutes = $lowMinutes })" }
            return "$name$shares…"
        }
        'signal' {
            if ($action -notin 'stop-one', 'trailing-stop', 'lower-low', 'breakout-one') { return $null }

            $which = if ($Event.trigger -ceq 'trailing') { 'Percent trailing stop' } elseif ($Event.trigger -ceq 'price') { "Price stop (below $(Format-PanelPrice $Event.threshold))" }
                elseif ($Event.trigger -ceq 'lower-low' -and $Operation -and $null -ne $Operation.threshold) { "${low} (below $(Format-PanelPrice $Event.referenceLow))" } else { $name }
            return "Triggered! $which → ordering$shares"
        }
        'merged' {
            if ($action -ceq 'lower-low' -and $null -eq $Event.threshold) { return "Changed to ${low} stop$(if ($Event.buffer) { " ($(Get-PanelBufferName $Event.buffer))" })" }
            if ($action -ceq 'lower-low') { return "Watching both stops: ${low} + below $(Format-PanelPrice $Event.threshold); whichever comes first sells all" }
            return "Stop price changed to $(Format-PanelPrice $Event.threshold)"
        }
        'dispatched' { $at = if ($Event.orderType -ceq 'market') { ', market order' } elseif ($Event.limit) { ", limit $(Format-PanelPrice $Event.limit)" } else { '' }; $via = if ([string]$Event.route -ceq 'api') { ' (Schwab API)' } else { '' }; return "Sent${via}: $name$shares$at" }
        'fillVerified' { return "Filled: $name$shares" }
        'fillDetail' { return [string]$Event.message }
        'reference' { return "$($low -replace ' low', '') stop level → $(Format-PanelPrice $Event.referenceLow)$(if ($null -ne $Event.swingLow -and [double]$Event.swingLow -ne [double]$Event.referenceLow) { " (low $(Format-PanelPrice $Event.swingLow) with a buffer below)" })" }
        'maxQuantity' { if ($Event.message) { return [string]$Event.message } else { return $null } }
        'waiting' { if ($Event.message) { return [string]$Event.message }; return 'Stop triggered: the whole position is sold as soon as the add-on buy finishes' }
        'restore' {
            switch -CaseSensitive ([string]$Event.kind) {
                'widen' { return 'The trading page was squeezed into a narrow view; it was widened temporarily to continue' }
                'tidy' { return 'The positions table on the trading page is unreadable; restoring the right sidebar and filters' }
                'chart' { return [string]$Event.message }
                'reselect' { if ($Event.message) { return [string]$Event.message } else { return 'The trading page had moved to another account; it was switched back to the bound account' } }
                'reload' { return [string]$Event.message }
                'auto-repair' { return [string]$Event.message }
                'reconnect' { if ($Event.message) { return [string]$Event.message }; return "Lost connection to the trading page; reconnect attempt $($Event.attempt)$(if ($Event.failed -eq $true) { ' failed' } else { ' succeeded; rules keep waiting as usual' })" }
                'reload-verified' { if ($Event.message) { return [string]$Event.message }; return 'The trading page was checked after the reload and is back to normal' }
                default { return "The trading page had moved elsewhere; it was switched back to $($Event.symbol)" }
            }
        }
        'retry' { if ($Event.attempt -eq 0) { return 'The market order did not go through; using a limit order instead' } else { return "Order attempt $($Event.attempt) failed; retrying ($(Convert-PanelReason $Event.message))" } }
        'warning' { return "Note: $($Event.message)" }
        'reconciled' { return [string]$Event.message }
        'error' { return "Not executed: $(Convert-PanelReason $Event.message)" }
        'fatal' { return "The executor exited with an error: $(Convert-PanelReason $Event.message)" }
        'result' {
            switch -CaseSensitive ($Event.status) {
                'pending-confirmation' { return "Not executed: $($Event.reason)" }
                'pending-blocked' { return "Submission blocked: $($Event.reason)" }
                'confirmed-not-executed' { return 'Broker check recorded; submit again if you still need the action' }

                'fill-verified' { if ($Event.stopKept) { return 'Position added: the original stop keeps watching and sells the whole position when triggered' } else { return $null } }
                'simulated' { return $null }
                'duplicate' { return $null }
                'merged' { return $null }
                'rejected' { if ($Event.reason) { return "Not executed: $(Convert-PanelReason $Event.reason)" } else { return $null } }
                'cancelled' { return 'Rule cancelled' }
                'unfilled' { return $null }
                'order-route' { return "Order route changed to `"$(if ([string]$Event.route -ceq 'web') { 'Web' } else { 'Auto (Schwab API by day, web page overnight)' })`"; takes effect from the next order" }
                'bar-source' { return "The source of candles was changed to `"$(Get-PanelSourceName $Event.source)`" (waiting rules are not affected)" }
                'repaired' { return "Trading page OK: position $([long]$Event.positionQuantity) shares, open orders $([int]$Event.working)" }
                'repair-failed' { return "Trading page not repaired: $(Convert-PanelReason $Event.reason)" }
                'nothing-to-cancel' { return 'No rule is being watched' }
                'superseded' { return $null }
                'busy' { return 'Another command is running (or a stop has just triggered); this one was not executed' }
                'expired' { return "$name did not finish in time" }
                'expired-position-needs-attention' { return "$name lapsed without triggering" }
                'disconnected-position-needs-attention' { return "$name was interrupted: lost connection to the trading page" }
                'position-needs-attention' { return 'Sell all did not succeed and the original stop has also ended: the position is unprotected now' }
                'reconcile' { return 'Sent, but no fill confirmed within 30 seconds: the backend reconciles by itself and unlocks once this symbol has no open orders' }
                'disconnected' { if ($Event.synthetic -eq $true) { return 'The executor exited unexpectedly and this rule is paused: the backend is auto-restarting and will restore it from the saved record' }; return 'Not executed: lost connection to the trading page' }
                default { return "Result: $($Event.status)" }
            }
        }
        default { return $null }
    }
}
