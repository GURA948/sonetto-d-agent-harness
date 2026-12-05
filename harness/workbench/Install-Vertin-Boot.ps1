# Registers the boot-time host online task (runs as SYSTEM before interactive logon).
# Requires an elevated PowerShell: Start-Process powershell -Verb RunAs -ArgumentList ...
param(
  [string] $Settings = 'D:\Codex\Sonetto\artifacts\vertin-workbench-v1\workbench.json',
  [string] $Backend = 'D:\Codex\Sonetto\windows\vertin-backend-20261124',
  [string] $ReceiptDir = 'D:\Codex\Sonetto\artifacts\vertin-workbench-v1\evidence\win-host-online',
  [string] $TaskName = 'SonettoVertinHostOnline',
  [string] $ResultFile = ''
)
$ErrorActionPreference = 'Stop'
$script = Join-Path $PSScriptRoot 'Start-Vertin-HostOnline.ps1'
if (-not (Test-Path -LiteralPath $script)) { throw 'Missing Start-Vertin-HostOnline.ps1' }
$arguments = '-NoProfile -ExecutionPolicy Bypass -File "{0}" -Settings "{1}" -Backend "{2}" -ReceiptDir "{3}"' -f `
  $script, $Settings, $Backend, $ReceiptDir
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arguments
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$settingsValue = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 10)
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal `
  -Settings $settingsValue -Description 'Report this Windows host online to the Sonetto backend before logon.' -Force | Out-Null
$task = Get-ScheduledTask -TaskName $TaskName
$info = Get-ScheduledTaskInfo -TaskName $TaskName
$result = [ordered]@{
  taskName = $task.TaskName
  state = [string]$task.State
  userId = [string]$task.Principal.UserId
  runLevel = [string]$task.Principal.RunLevel
  trigger = 'AtStartup'
  lastRunTime = [string]$info.LastRunTime
  lastResult = $info.LastTaskResult
}
$json = $result | ConvertTo-Json
if ($ResultFile) { Set-Content -LiteralPath $ResultFile -Value $json -Encoding utf8 }
Write-Output $json
