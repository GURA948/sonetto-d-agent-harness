# Boot-time host online reporter for the native Vertin workbench.
# Runs before the interactive logon (scheduled task as SYSTEM): starts the local
# project service when it is down, then posts /v1/hosts/online and keeps the receipt.
param(
  [string] $Settings = 'D:\Codex\Sonetto\artifacts\vertin-workbench-v1\workbench.json',
  [string] $Backend = 'D:\Codex\Sonetto\windows\vertin-backend-20261124',
  [string] $ReceiptDir = 'D:\Codex\Sonetto\artifacts\vertin-workbench-v1\evidence\win-host-online'
)
$ErrorActionPreference = 'Stop'
$node = 'C:\Program Files\nodejs\node.exe'
$env:SONETTO_BACKEND_ENV = Join-Path $Backend '.env'
$port = 47601
foreach ($line in Get-Content -LiteralPath $env:SONETTO_BACKEND_ENV -Encoding UTF8) {
  if ($line -match '^MUSE_PORT=([0-9]+)') { $port = [int]$Matches[1] }
}
New-Item -ItemType Directory -Force -Path $ReceiptDir | Out-Null
$listening = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $listening) {
  Start-Process -FilePath $node -ArgumentList @('--env-file=.env', 'dist/main.js') -WorkingDirectory $Backend -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $ReceiptDir 'service.out.log') `
    -RedirectStandardError (Join-Path $ReceiptDir 'service.err.log')
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 500
    $listening = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($listening) { break }
  }
}
$stdout = Join-Path $ReceiptDir 'host-online.out.log'
$stderr = Join-Path $ReceiptDir 'host-online.err.log'
$report = Join-Path $PSScriptRoot 'report-host-online.mjs'
$receipt = Join-Path $ReceiptDir 'host-online-receipt.json'
$process = Start-Process -FilePath $node -ArgumentList @($report, $Settings, $receipt) -NoNewWindow -Wait -PassThru `
  -RedirectStandardOutput $stdout -RedirectStandardError $stderr
$summary = [ordered]@{
  at = (Get-Date).ToString('o')
  projectServiceListening = [bool]$listening
  exitCode = $process.ExitCode
  receipt = $receipt
}
$summary | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $ReceiptDir 'boot-summary.json') -Encoding utf8
Get-Content -LiteralPath $stdout -ErrorAction SilentlyContinue | Write-Output
Get-Content -LiteralPath $stderr -ErrorAction SilentlyContinue | Write-Output
if ($process.ExitCode -ne 0) { exit $process.ExitCode }
