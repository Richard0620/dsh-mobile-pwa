# 自愈：dsh-mobile-plugin 升级会覆盖我们的宿主补丁。
# 1) push-notify.js：Web Push 镜像补丁（整文件来自 patches/push-notify.js）
# 2) lib/mobile/guarded.js：Web PWA 放行补丁（适配 0.5.194+ 的 E2EE v2 强制拦截，幂等锚点注入）
# 路径与 patches/check.mjs 保持一致：DSH_HOME 默认 %USERPROFILE%\.dsh，DSH_PROFILE 默认 desktop。
$ErrorActionPreference = 'Stop'

$dshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
$dshProfile = if ($env:DSH_PROFILE) { $env:DSH_PROFILE } else { 'desktop' }
$mobileDir = Join-Path $dshHome "profiles\$dshProfile\node_modules\dsh-mobile-plugin\lib\mobile"
$src = Join-Path $PSScriptRoot 'push-notify.js'          # 打好补丁的版本（与本脚本同目录）
$dst = Join-Path $mobileDir 'push-notify.js'
$guarded = Join-Path $mobileDir 'guarded.js'
$log = Join-Path $dshHome 'push-patch.log'

function Write-Log($msg) {
  $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
  $dir = Split-Path -Parent $log
  if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  Add-Content -Path $log -Value $line -Encoding UTF8
}

function Invoke-PushNotifyPatch {
  if (-not (Test-Path $dst)) { return }                # 0.5.194+ 已移除旧文件，静默跳过，继续 guarded.js
  if (-not (Test-Path $src)) { Write-Log '源补丁不存在，跳过 push-notify.js'; return }

  $cur = Get-Content $dst -Raw -Encoding UTF8
  if ($cur -match 'mirrorToWebPush') { return }          # 已打过，静默退出

  $tmp = Join-Path $env:TEMP ("push-notify.candidate-{0}.js" -f (Get-Date -Format 'yyyyMMdd-HHmmssfff'))
  Copy-Item $src $tmp -Force
  & node --check $tmp 2>$null
  if ($LASTEXITCODE -ne 0) {
    Remove-Item $tmp -Force -ErrorAction SilentlyContinue
    Write-Log 'push-notify.js 候选补丁语法校验失败，放弃'
    return
  }

  Copy-Item $dst "$dst.bak-$(Get-Date -Format yyyyMMdd-HHmmss)" -Force
  Copy-Item $src $dst -Force
  Remove-Item $tmp -Force -ErrorAction SilentlyContinue
  Write-Log 'push-notify.js 补丁已自动重贴'
}

function Invoke-GuardedPatch {
  if (-not (Test-Path $guarded)) {
    Write-Log "guarded.js 不存在，跳过 Web PWA 放行补丁：$guarded"
    return
  }

  $cur = Get-Content $guarded -Raw -Encoding UTF8
  if ($cur -match 'isWebPwa') {
    Write-Log 'guarded.js 已包含 isWebPwa，跳过'
    return
  }

  $anchorRegex = '(?m)^([ \t]*)const authRecord = req\.__dshRecord[ \t]*(?=\r?\n|$)'
  $anchorMatches = [regex]::Matches($cur, $anchorRegex)
  $blockKey = 'if (envelope && authRecord && !authRecord.deviceKey)'
  $blockProto = 'if (envelope && authRecord && !isProto2(req))'
  $keyCount = ([regex]::Matches($cur, [regex]::Escape($blockKey))).Count
  $protoCount = ([regex]::Matches($cur, [regex]::Escape($blockProto))).Count
  $nl = if ($cur -match "`r`n") { "`r`n" } else { "`n" }

  if ($anchorMatches.Count -ne 1 -or $keyCount -ne 1 -or $protoCount -ne 1) {
    Write-Log ("guarded.js 锚点不匹配（authRecord={0}, deviceKey={1}, proto2={2}），跳过，未修改上游文件" -f $anchorMatches.Count, $keyCount, $protoCount)
    return
  }

  $m = $anchorMatches[0]
  $indent = $m.Groups[1].Value
  $insertAt = $m.Index + $m.Length
  $patched = $cur.Insert($insertAt, $nl + $indent + "const isWebPwa = Boolean(authRecord && authRecord.platform === 'web')")
  $patched = $patched.Replace($blockKey, 'if (envelope && authRecord && !isWebPwa && !authRecord.deviceKey)')
  $patched = $patched.Replace($blockProto, 'if (envelope && authRecord && !isWebPwa && !isProto2(req))')

  $tmp = Join-Path $env:TEMP ("guarded.candidate-{0}.js" -f (Get-Date -Format 'yyyyMMdd-HHmmssfff'))
  # 必须写无 BOM UTF-8：Windows PowerShell 5.1 的 Set-Content -Encoding UTF8 会带 BOM。
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($tmp, $patched, $utf8NoBom)
  & node --check $tmp 2>$null
  if ($LASTEXITCODE -ne 0) {
    Remove-Item $tmp -Force -ErrorAction SilentlyContinue
    Write-Log 'guarded.js 候选补丁语法校验失败，放弃（未修改上游文件）'
    return
  }

  Copy-Item $guarded "$guarded.bak-$(Get-Date -Format yyyyMMdd-HHmmss)" -Force
  Copy-Item $tmp $guarded -Force
  Remove-Item $tmp -Force -ErrorAction SilentlyContinue
  Write-Log 'guarded.js Web PWA 放行补丁已自动贴上（需彻底重启 DSH 桌面端生效）'
}

try {
  Invoke-PushNotifyPatch
  Invoke-GuardedPatch
} catch {
  Write-Log "出错: $($_.Exception.Message)"
}
