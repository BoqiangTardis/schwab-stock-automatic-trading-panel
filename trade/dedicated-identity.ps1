$ErrorActionPreference='Stop'

$profileDir = if ($env:TRADINGSYS_CHROME_PROFILE) { $env:TRADINGSYS_CHROME_PROFILE } else { '<<CHROME_PROFILE_DIR>>' }
$taskName = if ($env:TRADINGSYS_CHROME_TASK) { $env:TRADINGSYS_CHROME_TASK } else { '<<CHROME_SCHEDULED_TASK_NAME>>' }
$chrome='C:\Program Files\Google\Chrome\Application\chrome.exe'
if(!(Test-Path -LiteralPath $profileDir -PathType Container)){throw 'dedicated profile missing'}
function HasProfile([string]$argsText){$e=[regex]::Escape($profileDir);($argsText.Replace('/','\') -match ('(?:^|\s)"?--user-data-dir=(?:"' + $e + '"|' + $e + '"?)(?:\s|$)'))}
$t=(Get-ScheduledTask -TaskName $taskName).Actions
if(@($t).Count -ne 1 -or !(HasProfile $t.Arguments) -or $t.Arguments -notmatch '(?:^|\s)--remote-debugging-address=127\.0\.0\.1(?:\s|$)' -or $t.Arguments -notmatch '(?:^|\s)--remote-debugging-port=9222(?:\s|$)'){throw 'dedicated task identity mismatch'}
$p=@(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object {$_.ExecutablePath -ieq $chrome -and $_.CommandLine -notmatch '(?:^|\s)--type=' -and (HasProfile $_.CommandLine)})
if($p.Count -ne 1){throw 'dedicated process identity mismatch'}
$c=New-Object Net.Sockets.TcpClient
try{if(!($c.ConnectAsync('127.0.0.1',9222).Wait(3000))){throw 'dedicated socket timeout'};$rows=@(Get-NetTCPConnection -LocalPort 9222 -ErrorAction Stop | Where-Object {$_.OwningProcess -ne 0});if(!$rows.Count -or @($rows|Where-Object {$_.LocalAddress -notin @('127.0.0.1','::1') -or $_.OwningProcess -ne $p[0].ProcessId}).Count){throw 'dedicated socket owner mismatch'}}finally{$c.Dispose()}
Write-Output 'VERIFIED'
