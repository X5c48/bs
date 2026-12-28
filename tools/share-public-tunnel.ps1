param(
  [switch]$ReadOnly,
  [string]$Token = ''
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function New-ShareToken {
  $alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
  $bytes = New-Object byte[] 12
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $chars = foreach ($b in $bytes) { $alphabet[$b % $alphabet.Length] }
  return (-join $chars)
}

if (-not $Token -or -not $Token.Trim()) {
  $Token = New-ShareToken
} else {
  $Token = $Token.Trim()
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$wuyingDir = Split-Path -Parent $scriptDir
$bisheDir  = Split-Path -Parent $wuyingDir
$openCmd   = Join-Path $bisheDir '打开物映.cmd'
if (-not (Test-Path -LiteralPath $openCmd)) {
  $openCmd = Join-Path $wuyingDir '打开物映.cmd'
}

function Get-WorkspaceHealth {
  try {
    return Invoke-RestMethod -Uri 'http://127.0.0.1:8881/api/workspace/health' -TimeoutSec 2
  } catch {
    return $null
  }
}

function Find-Cloudflared {
  $cmd = Get-Command cloudflared -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) { return $cmd.Source }
  $candidates = @(
    (Join-Path $env:LOCALAPPDATA 'wuying-tools\cloudflared.exe'),
    (Join-Path $env:ProgramFiles 'cloudflared\cloudflared.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'cloudflared\cloudflared.exe')
  )
  foreach ($p in $candidates) {
    if ($p -and (Test-Path -LiteralPath $p)) { return $p }
  }
  return $null
}

function Install-Cloudflared {
  $toolDir = Join-Path $env:LOCALAPPDATA 'wuying-tools'
  New-Item -ItemType Directory -Path $toolDir -Force | Out-Null
  $target = Join-Path $toolDir 'cloudflared.exe'
  Write-Host '未检测到 cloudflared，正在自动下载官方单文件客户端（仅首次需要，约 35MB）…' -ForegroundColor Yellow
  $urls = @(
    'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe',
    'https://ghfast.top/https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe'
  )
  foreach ($u in $urls) {
    try {
      Write-Host ('尝试下载：' + $u) -ForegroundColor DarkGray
      $tmp = $target + '.downloading'
      & curl.exe --fail --location --connect-timeout 15 --max-time 180 --progress-bar --output $tmp $u
      if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $tmp) -and (Get-Item -LiteralPath $tmp).Length -gt 10MB) {
        Move-Item -LiteralPath $tmp -Destination $target -Force
        Write-Host ('下载完成：' + $target) -ForegroundColor Green
        return $target
      }
    } catch {}
  }
  $winget = Get-Command winget -ErrorAction SilentlyContinue
  if ($winget) {
    Write-Host '尝试通过 winget 安装 Cloudflare.cloudflared…' -ForegroundColor Yellow
    & winget install --id Cloudflare.cloudflared -e --accept-source-agreements --accept-package-agreements
    $found = Find-Cloudflared
    if ($found) { return $found }
  }
  throw "自动下载 cloudflared 失败。请手动下载 cloudflared-windows-amd64.exe 放到 $target 后重新双击本脚本。"
}

Write-Host '============================================================' -ForegroundColor Cyan
Write-Host '  物映 Wuying · 免费临时公网分享隧道（Cloudflare Tunnel）' -ForegroundColor Cyan
Write-Host '============================================================' -ForegroundColor Cyan
Write-Host ''

# 1. 确保物映工作区（含单端口代理）和出图后台已启动
$health = Get-WorkspaceHealth
if (-not ($health -and $health.workspace -eq 2 -and $health.comfyProxy -eq $true -and $health.imageApiProxy -eq $true)) {
  Write-Host '[1/3] 正在启动物映工作区与出图后台…' -ForegroundColor Yellow
  & cmd.exe /c "`"$openCmd`" --no-browser"
  if ($LASTEXITCODE -ne 0) {
    throw '启动物映失败，请先单独双击「打开物映.cmd」排查错误。'
  }
  $health = Get-WorkspaceHealth
  if (-not ($health -and $health.imageApiProxy -eq $true)) {
    throw '物映工作区未就绪或未加载最新单端口代理版本，请先运行「关闭物映.cmd」再试。'
  }
} else {
  Write-Host '[1/3] 物映工作区（8881）已在线。' -ForegroundColor Green
}

# 2. 查找或自动安装 cloudflared
$cf = Find-Cloudflared
if (-not $cf) {
  $cf = Install-Cloudflared
}
Write-Host ('[2/3] 使用隧道客户端：' + $cf) -ForegroundColor Green
Write-Host '[3/3] 正在向 Cloudflare 申请免费 HTTPS 临时公网链接（约 3~10 秒）…' -ForegroundColor Yellow

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $cf
$psi.Arguments = 'tunnel --no-autoupdate --protocol http2 --url http://127.0.0.1:8881'
$psi.UseShellExecute = $false
$psi.RedirectStandardError = $true
$psi.RedirectStandardOutput = $true
$psi.CreateNoWindow = $true

$proc = New-Object System.Diagnostics.Process
$proc.StartInfo = $psi
[void]$proc.Start()

$registeredHost = $null
$urlRegex = [regex]'https://([a-z0-9-]+\.trycloudflare\.com)'

$deadline = [DateTime]::UtcNow.AddSeconds(60)
$connected = $false
$shareUrl = $null
try {
  $streams = @($proc.StandardError, $proc.StandardOutput)
  $reads = @($streams[0].ReadLineAsync(), $streams[1].ReadLineAsync())
  while ($reads[0] -or $reads[1]) {
    if (-not $shareUrl -and [DateTime]::UtcNow -ge $deadline) {
      throw '60 秒内未建立公网连接。请检查网络或代理能否访问 api.trycloudflare.com 和 Cloudflare 隧道端口 TCP 7844，再重新双击。'
    }
    $idle = $true
    foreach ($i in 0,1) {
      if (-not $reads[$i] -or -not $reads[$i].IsCompleted) { continue }
      $idle = $false
      $line = $reads[$i].GetAwaiter().GetResult()
      if ($null -eq $line) { $reads[$i] = $null; continue }
      $reads[$i] = $streams[$i].ReadLineAsync()
      if ($line -match '\bERR\b|failed|error=') {
        Write-Host ('[cloudflared] ' + $line) -ForegroundColor DarkYellow
      }
      if ($shareUrl) { continue }
      if ($line -match 'Registered tunnel connection') { $connected = $true }
      $m = $urlRegex.Match($line)
      if ($m.Success -and -not $registeredHost) {
        $registeredHost = $m.Groups[1].Value.ToLowerInvariant()
        Write-Host '已分配临时域名，正在等待隧道连通…' -ForegroundColor Cyan
      }
      if ($registeredHost -and $connected) {
        $regBody = @{ host = $registeredHost; token = $Token; readOnly = [bool]$ReadOnly } | ConvertTo-Json -Compress
        $null = Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:8881/api/workspace/public-tunnel' `
          -Headers @{ Origin = 'http://127.0.0.1:8881' } `
          -ContentType 'application/json' -Body $regBody -TimeoutSec 5

        $shareUrl = 'https://' + $registeredHost + '/files.html?token=' + [uri]::EscapeDataString($Token)
        $copyNote = '已复制，可直接粘贴'
        try { Set-Clipboard -Value $shareUrl -ErrorAction Stop } catch { $copyNote = '请手动复制下方网址' }

        $hNow = Get-WorkspaceHealth
        $gpuNote = '本机 ComfyUI（8188）或已配置的外部生图 API'
        if ($hNow -and $hNow.cloudGpu -and $hNow.cloudGpu.ready) {
          $gpuNote = 'AutoDL 云端算力已就绪（' + $hNow.cloudGpu.alias + ' -> 8190）'
        } elseif ($hNow -and $hNow.cloudGpu -and $hNow.cloudGpu.configured) {
          $gpuNote = 'AutoDL 当前未在线（如需强算力请先在 AutoDL 控制台开机，或使用本机 8188 / 外部 API）'
        }
        $modeNote = if ($ReadOnly) { '只读展示（禁止修改项目与出图）' } else { '协作体验（可画图与出图；已禁止删项目、导入/导出备份与后台管理）' }

        Write-Host ''
        Write-Host '============================================================' -ForegroundColor Green
        Write-Host ('  公网分享链接已就绪，' + $copyNote) -ForegroundColor Green
        Write-Host ''
        Write-Host ('  分享网址：' + $shareUrl) -ForegroundColor White
        Write-Host ('  访问口令：' + $Token) -ForegroundColor White
        Write-Host ('  分享模式：' + $modeNote) -ForegroundColor Cyan
        Write-Host ''
        Write-Host ('  当前算力：' + $gpuNote) -ForegroundColor Cyan
        Write-Host '  请只分享给可信的人。关闭本窗口或按 Ctrl+C 后，公网链接与口令立即失效。' -ForegroundColor Yellow
        Write-Host '============================================================' -ForegroundColor Green
        Write-Host ''
      }
    }
    if ($idle) { Start-Sleep -Milliseconds 100 }
  }
  if (-not $shareUrl) { throw '未建立公网连接，请检查网络或代理后重试。' }
  throw '公网连接已断开，请重新双击获取新链接。'
} finally {
  if ($registeredHost) {
    try {
      $rmBody = @{ remove = $registeredHost } | ConvertTo-Json -Compress
      $null = Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:8881/api/workspace/public-tunnel' `
        -Headers @{ Origin = 'http://127.0.0.1:8881' } `
        -ContentType 'application/json' -Body $rmBody -TimeoutSec 3
    } catch {}
  }
  if ($proc -and -not $proc.HasExited) {
    try { $proc.Kill() } catch {}
  }
  Write-Host ''
  if ($shareUrl) { Write-Host '公网临时隧道已停止，分享链接已失效。' -ForegroundColor Yellow }
}

