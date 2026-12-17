# Start the agents bridge + reverse tunnel (idempotent). Used at logon.
$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$logDir = Join-Path $env:LOCALAPPDATA 'agents-bridge'
New-Item -ItemType Directory -Force $logDir | Out-Null
$log = Join-Path $logDir 'start.log'
function L([string]$m) { Add-Content $log ("{0} {1}" -f (Get-Date -Format s), $m) }

if (-not $env:BRIDGE_TOKEN) {
  $tf = Join-Path $logDir 'token.txt'
  if (Test-Path $tf) { $env:BRIDGE_TOKEN = (Get-Content $tf -Raw).Trim() }
}
if (-not $env:BRIDGE_TOKEN) { L 'no BRIDGE_TOKEN; abort'; exit 1 }

# Keep token.txt in sync with the effective token, so env-less processes agree.
$tfSync = Join-Path $logDir 'token.txt'
$tfCur = ''
if (Test-Path $tfSync) { $tfCur = (Get-Content $tfSync -Raw).Trim() }
if ($tfCur -ne $env:BRIDGE_TOKEN) {
  Set-Content -Path $tfSync -Value $env:BRIDGE_TOKEN -NoNewline -Encoding ascii
  L 'token.txt synced'
}

$node = 'C:\Program Files\nodejs\node.exe'
$bridge = Join-Path $here 'bridge.mjs'
$tunnel = Join-Path $here 'tunnel.ps1'

$listen = Get-NetTCPConnection -LocalPort 18888 -State Listen -ErrorAction SilentlyContinue
if (-not $listen) {
  Start-Process -FilePath $node -ArgumentList $bridge -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $logDir 'bridge.out.log') `
    -RedirectStandardError  (Join-Path $logDir 'bridge.err.log')
  L 'bridge started'
} else {
  $healthy = $false
  try {
    $resp = Invoke-WebRequest -Uri 'http://127.0.0.1:18888/health' -TimeoutSec 2 -UseBasicParsing -ErrorAction Stop
    $healthy = ($resp.StatusCode -ge 200 -and $resp.StatusCode -lt 300)
  } catch {
    $healthy = $false
  }
  if ($healthy) {
    L 'bridge already listening (health OK)'
  } else {
    $pids = @($listen | Select-Object -ExpandProperty OwningProcess -Unique) -join ','
    L ("WARNING: port 18888 is listening (pid={0}) but http://127.0.0.1:18888/health failed; zombie process occupying the port? inspect/kill the stale bridge and restart" -f $pids)
  }
}

$running = Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -like '*agents\tunnel.ps1*' }
if (-not $running) {
  Start-Process powershell -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $tunnel -WindowStyle Hidden
  L 'tunnel loop started'
} else {
  L 'tunnel loop already running'
}
