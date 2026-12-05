# Logon starter for the native Vertin workbench.
# Starts the local project service when it is down, reports the host online for this
# boot, then opens the last Vertin binding. The pairing token stays in the backend
# env file and is read by report-host-online.mjs / open.mjs.
param(
  [string] $Settings = 'D:\Codex\Sonetto\artifacts\vertin-workbench-v1\workbench.json',
  [string] $Backend = 'D:\Codex\Sonetto\windows\vertin-backend-20261124',
  [string] $Receipt = 'D:\Codex\Sonetto\artifacts\vertin-workbench-v1\evidence\win-return-20261125\logon-receipt.json'
)
$ErrorActionPreference = 'Stop'
$node = 'C:\Program Files\nodejs\node.exe'
$env:SONETTO_BACKEND_ENV = Join-Path $Backend '.env'
$env:SONETTO_HARNESS_NODE = $node
$port = 47601
$token = $null
foreach ($line in Get-Content -LiteralPath $env:SONETTO_BACKEND_ENV -Encoding UTF8) {
  if ($line -match '^MUSE_PORT=([0-9]+)') { $port = [int]$Matches[1] }
  if ($line -match '^MUSE_PAIRING_TOKEN=(.+)$') { $token = $Matches[1].Trim() }
}
$listening = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $listening) {
  Start-Process -FilePath $node -ArgumentList @('--env-file=.env', 'dist/main.js') -WorkingDirectory $Backend -WindowStyle Hidden
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 500
    $listening = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($listening) { break }
  }
}
Set-Location -LiteralPath $PSScriptRoot
$receiptDir = Split-Path -Parent $Receipt
New-Item -ItemType Directory -Force -Path $receiptDir | Out-Null

# 1) This boot's host online receipt (idempotent by requestId when retried).
# 旧后端（如 671d9e4）没有 /v1/hosts/online，硬报只会留下 404 回执；开机任务已经在
# 有该路由的后端上报过，这里探测一次，404 就跳过（401/200 都算支持）。
$supportsHostOnline = $false
$probeHeaders = @{}
if ($token) { $probeHeaders['authorization'] = 'Bearer ' + $token }
try {
  $probe = Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 -Headers $probeHeaders -Uri ("http://127.0.0.1:{0}/v1/hosts/online?host=probe" -f $port)
  $supportsHostOnline = $true
} catch {
  $status = $null
  if ($_.Exception.Response) { $status = [int]$_.Exception.Response.StatusCode }
  $supportsHostOnline = ($status -ne 404)
}
$onlineOut = Join-Path $receiptDir 'logon-host-online.out.log'
$onlineErr = Join-Path $receiptDir 'logon-host-online.err.log'
$onlineReceipt = Join-Path $receiptDir 'logon-host-online-receipt.json'
$online = $null
if ($supportsHostOnline) {
  $online = Start-Process -FilePath $node `
    -ArgumentList @((Join-Path $PSScriptRoot 'report-host-online.mjs'), $Settings, $onlineReceipt) `
    -NoNewWindow -PassThru -RedirectStandardOutput $onlineOut -RedirectStandardError $onlineErr
  # Start-Process -Wait 会等重定向句柄关闭；后端/子进程继承句柄时任务会挂到下次开机。
  if (-not $online.WaitForExit(60000)) { Stop-Process -Id $online.Id -Force -ErrorAction SilentlyContinue }
} else {
  '{"skipped":"hosts_online_route_missing"}' | Set-Content -LiteralPath $onlineReceipt -Encoding utf8
}

# 2) Open the last binding. Redirect files keep PS 5.1 from turning stderr lines
#    into terminating NativeCommandError (logon must not die on a harmless line).
$openOut = Join-Path $receiptDir 'logon-open.out.log'
$openErr = Join-Path $receiptDir 'logon-open.err.log'
$opened = Start-Process -FilePath $node `
  -ArgumentList @((Join-Path $PSScriptRoot 'open.mjs'), $Settings) `
  -NoNewWindow -PassThru -RedirectStandardOutput $openOut -RedirectStandardError $openErr
if (-not $opened.WaitForExit(120000)) { Stop-Process -Id $opened.Id -Force -ErrorAction SilentlyContinue }
$raw = @()
if (Test-Path -LiteralPath $openOut) { $raw = Get-Content -LiteralPath $openOut -Encoding UTF8 }
$openLine = $raw | Where-Object { $_ -match '"pid"' } | Select-Object -Last 1
$onlineLine = $null
if (Test-Path -LiteralPath $onlineOut) {
  $onlineLine = (Get-Content -LiteralPath $onlineOut -Encoding UTF8 | Select-Object -Last 1)
}
$receiptValue = [ordered]@{
  at = (Get-Date).ToString('o')
  projectServiceListening = [bool]$listening
  hostOnlineSkipped = -not $supportsHostOnline
  hostOnline = if ($onlineLine) { $onlineLine | ConvertFrom-Json } else { $null }
  hostOnlineExitCode = if ($online) { $online.ExitCode } else { $null }
  hostOnlineReceipt = $onlineReceipt
  open = if ($openLine) { $openLine | ConvertFrom-Json } else { $null }
  openExitCode = $opened.ExitCode
  continuedLocally = [bool]($raw -join "`n" -match 'local-binding')
}
$receiptValue | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $Receipt -Encoding utf8
$raw | Write-Output
if (-not $openLine) { exit 1 }
