param([ValidateSet('serve','send','status')][string]$Action='send',[ValidatePattern('^[a-z0-9-]{1,32}$')][string]$Channel='trade',[string]$Intent,[string]$SessionId,[int]$WrapperPid)
$ErrorActionPreference='Stop'
$me=[Security.Principal.WindowsIdentity]::GetCurrent().User
$name="TradingSys-$($me.Value)-$Channel"
$utf=New-Object Text.UTF8Encoding($false,$true)
[Console]::OutputEncoding=$utf; [Console]::InputEncoding=$utf
function Read-Frame($stream,$limit){
 $buf=New-Object byte[] $limit; $count=0; $clock=[Diagnostics.Stopwatch]::StartNew()
 while($count -lt $limit){
  $left=2000-[int]$clock.ElapsedMilliseconds
  if($left -le 0){throw 'frame timeout'}
  $task=$stream.ReadAsync($buf,$count,$limit-$count)
  if(!$task.Wait($left)){throw 'frame timeout'}
  $read=$task.Result
  if($read -eq 0){throw 'incomplete frame'}
  $end=[Array]::IndexOf($buf,[byte]10,$count,$read)
  $count+=$read
  if($end -ge 0){if($end -ne $count-1){throw 'extra frame data'};return $utf.GetString($buf,0,$end)}
 }
 throw 'frame too long'
}
if($Action -eq 'serve'){
 $acl=New-Object IO.Pipes.PipeSecurity; $acl.SetOwner($me);$acl.SetAccessRuleProtection($true,$false)
 $acl.AddAccessRule((New-Object IO.Pipes.PipeAccessRule((New-Object Security.Principal.SecurityIdentifier('S-1-5-2')),'FullControl','Deny')))
 $acl.AddAccessRule((New-Object IO.Pipes.PipeAccessRule($me,'FullControl','Allow')))
 $p=New-Object IO.Pipes.NamedPipeServerStream($name,[IO.Pipes.PipeDirection]::InOut,1,[IO.Pipes.PipeTransmissionMode]::Byte,[IO.Pipes.PipeOptions]::Asynchronous,4096,4096,$acl)
 if(!$SessionId -or $WrapperPid -le 0){throw 'missing session identity'}
 [Console]::Error.WriteLine('PIPE_READY')
 try{while($true){$p.WaitForConnection();$forwarded=$false;$responded=$false;try{
   $line=Read-Frame $p 4096
   if($line -ceq 'STATUS'){$reply=(@{sessionId=$SessionId;pid=$WrapperPid}|ConvertTo-Json -Compress)}else{
     if(!$line.StartsWith('{') -or $line.Contains("`r")){throw 'invalid frame'}
     $obj=ConvertFrom-Json -InputObject $line -ErrorAction Stop
     if($obj.sessionId -isnot [string] -or $obj.sessionId -cne $SessionId){throw 'session mismatch'}
     $obj.PSObject.Properties.Remove('sessionId');$forwarded=$true;[Console]::Out.WriteLine('PIPE_BUSY');[Console]::Out.WriteLine(($obj|ConvertTo-Json -Compress -Depth 10));[Console]::Out.Flush();$reply='FORWARDED'
   };$responded=$true;$ack=$utf.GetBytes($reply+"`n");$p.Write($ack,0,$ack.Length);$p.Flush();if((Read-Frame $p 16) -ne 'READ'){throw 'invalid delivery acknowledgement'}
 }catch{
  $state=if($forwarded){'DELIVERY_UNKNOWN'}else{'NOT_RECEIVED'}
  [Console]::Error.WriteLine(($state+': '+$_.Exception.Message))
  if(!$responded -and !$forwarded){try{$failure=$utf.GetBytes("NOT_RECEIVED`n");$p.Write($failure,0,$failure.Length);$p.Flush();$null=Read-Frame $p 16}catch{}}
 }finally{$p.Disconnect();[Console]::Out.WriteLine('PIPE_IDLE');[Console]::Out.Flush()}}}finally{$p.Dispose()}
}else{
 if($Action -eq 'status'){$Intent='STATUS'}elseif(!$Intent){$Intent=[Console]::In.ReadLine()};if(!$Intent -or $Intent.Contains("`n") -or $Intent.Contains("`r") -or $utf.GetByteCount($Intent) -gt 4094){throw 'invalid intent'};if($Action -ne 'status'){$null=ConvertFrom-Json -InputObject $Intent -ErrorAction Stop}
 $p=New-Object IO.Pipes.NamedPipeClientStream('.',$name,[IO.Pipes.PipeDirection]::InOut,[IO.Pipes.PipeOptions]::Asynchronous,[Security.Principal.TokenImpersonationLevel]::Identification)
 try{try{$p.Connect(1500)}catch [TimeoutException]{throw (New-Object TimeoutException("NOT_CONNECTED: pipe connection timed out"))};if($p.GetAccessControl().GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $me.Value){throw 'pipe owner mismatch'};$data=$utf.GetBytes($Intent+"`n");$p.Write($data,0,$data.Length);$p.Flush();$response=Read-Frame $p 200;if($Action -eq 'status'){$null=ConvertFrom-Json $response -ErrorAction Stop}elseif($response -ceq 'NOT_RECEIVED'){throw 'NOT_RECEIVED: command was not forwarded; safe to submit again'}elseif($response -cne 'FORWARDED'){throw 'unknown delivery; do not retry'};$ack=$utf.GetBytes("READ`n");$p.Write($ack,0,$ack.Length);$p.Flush();if($Action -eq 'status'){Write-Output $response}else{Write-Output 'FORWARDED (not a broker receipt)'}}finally{$p.Dispose()}
}
