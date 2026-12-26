function Assert-PanelMax([bool]$Ok, [string]$Message) { if (!$Ok) { throw "Max: $Message" }; $script:PanelMaxChecks++ }
$script:PanelMaxChecks = 0
$eventDir = Join-Path ([IO.Path]::GetTempPath()) "panel-max-$([guid]::NewGuid().ToString('N'))"
[void][IO.Directory]::CreateDirectory($eventDir)
$name = 'maxfix'
$fixture = Join-Path $eventDir "$name.jsonl"
$statusFile = Join-Path $eventDir "$name.status.json"
$identity = @{ sessionId = 'fixture-max'; pid = $PID }
$end = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + 7200000L
$script:PanelMaxSent = $null

function Invoke-PanelBridge([string]$Action, [string]$Channel, [string]$Intent = '') { $script:PanelMaxSent = $Intent | ConvertFrom-Json; throw 'Test: command intercepted, nothing was sent' }
function Send-PanelMaxProbe([string]$Action) {
    $script:PanelMaxSent = $null
    try { Send-PanelIntent $Action; '' } catch { $_.Exception.Message }
}
$goodMax = @{ funds = 1010.55; at = 1; basis = 'fixed-limit' }
try {
    $state.statusPath = Join-Path $eventDir 'panel-status.json'
    $privacy.Checked = $false; $stopKind.SelectedIndex = 0; $limit.Clear(); $state.maxQty = $false
    $moreRow.Visible = $false; $moreNote.Visible = $false
    Add-PanelFixture @{ event = 'ready'; mode = 'live'; symbol = 'SOXS'; liveAuthorized = $true; sessionEnd = $end; lowerLowAvailable = $true; account = '*123'; positionQuantity = 0; working = 0; maxBuy = $true; maxBuyFixedLimit = $true }
    Add-PanelFixture @{ event = 'bridgeReady' }
    Complete-PanelConnection $identity $name $fixture
    Set-PanelFixtureStatus @{ positionQuantity = 0; orderRoute = 'api'; maxBuy = $goodMax }
    Assert-PanelMax ($buy.Enabled -and $breakout.Enabled -and (Test-PanelMaxBuy $state.binding)) 'ready with a fixed-price-Max backend'

    $quantity.Text = '20'; Update-PanelView
    Assert-PanelMax ($buy.Text -ceq 'Buy 20 shares' -and !(Test-PanelShown $qtyMax) -and !(Test-PanelShown $maxRow) -and $maxButton.Tag -eq $theme.ghost) 'hand-typed: no Max overlay, no extra row'
    $why = Send-PanelMaxProbe 'buy-one'
    Assert-PanelMax ($why -match 'intercepted' -and $script:PanelMaxSent.action -ceq 'buy-one' -and $script:PanelMaxSent.quantity -eq 20 -and $null -eq $script:PanelMaxSent.max) "hand-typed buy carries the typed quantity and no max flag: $why"
    $sizeBefore = $form.ClientSize
    $heightBefore = Get-PanelNeededHeight

    Set-PanelMaxMode $true
    Assert-PanelMax ($state.maxQty -and $maxButton.Tag -eq $theme.signal -and (Test-PanelShown $qtyMax) -and $qtyMax.Text -ceq '—' -and $buy.Text -ceq 'Buy' -and !$buy.Enabled -and $quantity.Text -ceq '20') "no price: Max disabled [$($qtyMax.Text)] [$($buy.Text)] enabled=$($buy.Enabled)"
    Assert-PanelMax ((Test-PanelShown $moreRow) -and (Test-PanelShown $limit)) 'the price box is shown when Max lights up'
    Assert-PanelMax ((Test-PanelShown $maxRow) -and $maxNote.Text -match '^Max cannot place an order now: Max needs a limit price first' -and $maxNote.ForeColor -eq $theme.red) "no-price reason: [$($maxNote.Text)]"
    $why = Send-PanelMaxProbe 'buy-one'
    Assert-PanelMax ($null -eq $script:PanelMaxSent -and $why -match 'This action is not available right now') "nothing is sent without a price (buy is disabled): $why"

    $limit.Text = '41'
    Assert-PanelMax ($qtyMax.Text -ceq '24' -and $buy.Text -ceq 'Buy 24 shares' -and $buy.Enabled -and $maxNote.Text -ceq 'Max 24 shares @ 41.00' -and $maxNote.ForeColor -eq $theme.muted) "price 41: [$($qtyMax.Text)] [$($maxNote.Text)]"
    Assert-PanelNoClip 'max on'
    $null = Assert-PanelFits 'max on'
    $why = Send-PanelMaxProbe 'buy-one'
    Assert-PanelMax ($why -match 'intercepted' -and $script:PanelMaxSent.quantity -eq 24 -and $script:PanelMaxSent.max -eq $true -and $script:PanelMaxSent.limit -eq 41) "Max buy carries the shown quantity and the fixed price: $why"
    if ($PreviewPath) { Save-PanelPreview ([IO.Path]::ChangeExtension($PreviewPath, $null).TrimEnd('.') + '-max.png') }
    $limit.Text = '50'
    Assert-PanelMax ($qtyMax.Text -ceq '20' -and $buy.Text -ceq 'Buy 20 shares' -and $maxNote.Text -match '@ 50\.00') "re-priced immediately: [$($qtyMax.Text)]"
    $why = Send-PanelMaxProbe 'buy-one'
    Assert-PanelMax ($script:PanelMaxSent.quantity -eq 20 -and $script:PanelMaxSent.limit -eq 50) "the click uses the current price, not the earlier one: $why"
    foreach ($bad in 'abc', '41.255', '0') {
        $limit.Text = $bad
        Assert-PanelMax ($qtyMax.Text -ceq '—' -and $buy.Text -ceq 'Buy' -and !$buy.Enabled -and $maxNote.ForeColor -eq $theme.red) "bad price [$bad]: no quantity, buy disabled"
        $why = Send-PanelMaxProbe 'buy-one'
        Assert-PanelMax ($null -eq $script:PanelMaxSent) "bad price [$bad]: nothing is sent: $why"
    }
    Assert-PanelMax ($maxNote.Text -match 'Invalid limit price') 'bad price is explained'
    $limit.Clear()
    Assert-PanelMax ($qtyMax.Text -ceq '—' -and !$buy.Enabled -and $maxNote.Text -match 'Max needs a limit price first') 'clearing the price disables Max at once (no stale quantity)'
    $limit.Text = '41'

    Set-PanelFixtureStatus @{ positionQuantity = 0; orderRoute = 'api'; maxBuy = @{ funds = 500 } }
    Assert-PanelMax ($qtyMax.Text -ceq '12' -and $buy.Text -ceq 'Buy 12 shares') 'follows the backend'

    foreach ($case in @(
            @{ route = 'api'; max = @{ funds = 20 }; want = 'Not enough available cash to buy 1 share at this limit price' }
            @{ route = 'api'; max = @{ reason = 'The available-funds data is too old' }; want = 'The available-funds data is too old' }
            @{ route = 'api'; max = @{ reason = 'Cannot read the account''s available funds (Max has not passed its go-live review; the switch is off)' }; want = 'the switch is off' }
            @{ route = 'web'; max = $goodMax; want = 'web channel' }
            @{ route = 'api'; max = $null; want = 'has not reported available funds yet' })) {
        Set-PanelFixtureStatus @{ positionQuantity = 0; orderRoute = $case.route; maxBuy = $case.max }
        Assert-PanelMax ($qtyMax.Text -ceq '—' -and $buy.Text -ceq 'Buy' -and !$buy.Enabled -and $maxNote.Text -match [regex]::Escape($case.want) -and $maxNote.Text -match '^Max cannot place an order now: ' -and $maxNote.ForeColor -eq $theme.red) "no quantity ($($case.want)): [$($maxNote.Text)]"
        $why = Send-PanelMaxProbe 'buy-one'
        Assert-PanelMax ($null -eq $script:PanelMaxSent -and $why -match 'This action is not available right now') "nothing is sent ($($case.want)), buy is disabled: $why"

        Assert-PanelMax ((Get-PanelMaxBuy $state.binding $state.status $limit.Text).reason -match [regex]::Escape($case.want)) "reason ($($case.want))"
        Assert-PanelNoClip "max unavailable ($($case.want))"
    }
    $state.status = $null; Update-PanelView
    Assert-PanelMax ($qtyMax.Text -ceq '—' -and $maxNote.Text -match 'has not reported') 'no fresh status'
    $why = Send-PanelMaxProbe 'buy-one'
    Assert-PanelMax ($null -eq $script:PanelMaxSent) "nothing is sent without a fresh status: $why"
    Set-PanelFixtureStatus @{ positionQuantity = 0; orderRoute = 'api'; maxBuy = $goodMax }

    $breakoutThreshold.Text = '45'
    $why = Send-PanelMaxProbe 'breakout-one'
    Assert-PanelMax ($null -eq $script:PanelMaxSent -and $why -match 'Breakout buy cannot use Max') "breakout refuses Max: $why"

    $privacy.Checked = $true; Update-PanelView
    Assert-PanelMax ($qtyMax.Text -ceq '*' -and $buy.Text -ceq 'Buy * shares' -and $maxNote.Text -match 'Max \* shares' -and $maxNote.Text -match '@ 41\.00' -and $maxNote.Text -notmatch '24') "privacy hides the Max quantity: [$($qtyMax.Text)] [$($buy.Text)] [$($maxNote.Text)]"
    Assert-PanelNoClip 'max on, privacy on'
    $privacy.Checked = $false; Update-PanelView
    Assert-PanelMax ($qtyMax.Text -ceq '24' -and $buy.Text -ceq 'Buy 24 shares') 'privacy off restores it'

    $limit.Clear()
    Set-PanelMaxMode $false
    $form.ClientSize = $sizeBefore; Update-PanelView
    Assert-PanelMax (!$state.maxQty -and $maxButton.Tag -eq $theme.ghost -and !(Test-PanelShown $qtyMax) -and !(Test-PanelShown $maxRow)) 'back to the typed quantity: Max overlay gone'
    Assert-PanelMax (!(Test-PanelShown $moreRow)) 'back to the typed quantity: the More row Max opened is closed again'
    Assert-PanelMax ($buy.Text -ceq 'Buy 20 shares' -and $quantity.Text -ceq '20') "back to the typed quantity: [$($buy.Text)] [$($quantity.Text)]"
    Assert-PanelMax ($buy.Enabled) 'back to the typed quantity: buy enabled again'
    Assert-PanelMax ((Get-PanelNeededHeight) -eq $heightBefore) 'the layout is back to what it was'
    $why = Send-PanelMaxProbe 'buy-one'
    Assert-PanelMax ($script:PanelMaxSent.quantity -eq 20 -and $null -eq $script:PanelMaxSent.max -and $null -eq $script:PanelMaxSent.limit) "hand-typed again: $why"
    $limit.Text = '41.5'
    $why = Send-PanelMaxProbe 'buy-one'
    Assert-PanelMax ($script:PanelMaxSent.quantity -eq 20 -and $null -eq $script:PanelMaxSent.max -and $script:PanelMaxSent.limit -eq 41.5) "hand-typed with limit protection is unchanged: $why"
    $limit.Clear()
    $why = Send-PanelMaxProbe 'breakout-one'
    Assert-PanelMax ($script:PanelMaxSent.action -ceq 'breakout-one' -and $script:PanelMaxSent.quantity -eq 20 -and $null -eq $script:PanelMaxSent.max) "hand-typed breakout: $why"
    $breakoutThreshold.Clear()
    Assert-PanelNoClip 'max off again'

    $moreRow.Visible = $true; $moreNote.Visible = $true
    Set-PanelMaxMode $true; Set-PanelMaxMode $false
    Assert-PanelMax ((Test-PanelShown $moreRow)) 'a manually opened More row stays open'
    $moreRow.Visible = $false; $moreNote.Visible = $false
    Clear-PanelBinding
    "PASS: fixed-price Max entry ($($script:PanelMaxChecks) checks): price required, tick check, re-price on edit, API only, reasons, privacy, breakout refusal, back to hand-typed"
} finally { [IO.Directory]::Delete($eventDir, $true) }
