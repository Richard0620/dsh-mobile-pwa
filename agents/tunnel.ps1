# Keep a reverse tunnel open: VPS 127.0.0.1:18888 -> host 127.0.0.1:18888
$key = if ($env:AGENTS_SSH_KEY) { $env:AGENTS_SSH_KEY } else { 'D:\Vibe\.ssh\keys\id_rsa_relay' }
$logDir = Join-Path $env:LOCALAPPDATA 'agents-bridge'
New-Item -ItemType Directory -Force $logDir | Out-Null
$log = Join-Path $logDir 'tunnel.log'

function L([string]$m) {
  try {
    if ((Test-Path $log) -and ((Get-Item -LiteralPath $log).Length -gt 1048576)) {
      $tail = Get-Content -LiteralPath $log -Tail 200 -ErrorAction SilentlyContinue
      if ($null -ne $tail) { Set-Content -LiteralPath $log -Value $tail -Encoding UTF8 }
      else { Clear-Content -LiteralPath $log -ErrorAction SilentlyContinue }
    }
  } catch {}
  Add-Content -Path $log -Value ("{0} {1}" -f (Get-Date -Format s), $m)
}

while ($true) {
  L 'connecting'
  & ssh -i $key -N -R 18888:127.0.0.1:18888 `
      -o BatchMode=yes -o StrictHostKeyChecking=no `
      -o ServerAliveInterval=15 -o ServerAliveCountMax=3 `
      -o ExitOnForwardFailure=yes root@38.189.61.57 2>> $log
  L 'ssh exited; retry in 5s'
  Start-Sleep -Seconds 5
}
