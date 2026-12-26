$ErrorActionPreference = 'Stop'
$port = 8771
$listening = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $port -State Listen -ErrorAction SilentlyContinue
if ($listening) { exit 0 }
$node = 'C:\Program Files\nodejs\node.exe'
$script = Join-Path $PSScriptRoot 'mobile-server.cjs'
$logDir = Join-Path (Split-Path $PSScriptRoot -Parent) 'output\mobile'
New-Item -ItemType Directory -Force $logDir | Out-Null
Start-Process -FilePath $node -ArgumentList ('"' + $script + '"') -WorkingDirectory $PSScriptRoot -WindowStyle Hidden `
  -RedirectStandardError (Join-Path $logDir 'mobile-server.err.log') -RedirectStandardOutput (Join-Path $logDir 'mobile-server.out.log')
