[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $WorkbenchSettings,
    [Parameter(Mandatory)] [string] $ServiceSettings,
    [ValidateNotNullOrEmpty()] [string[]] $ForegroundProcess,
    [string] $NodePath,
    [switch] $Once
)

$ErrorActionPreference = 'Stop'
$workbenchPath = (Resolve-Path -LiteralPath $WorkbenchSettings).Path
$servicePath = (Resolve-Path -LiteralPath $ServiceSettings).Path
$reporter = Join-Path $PSScriptRoot 'windows-standby.mjs'
if (!$NodePath) { $NodePath = (Get-Command node.exe).Source }
if (!$ForegroundProcess) {
    $service = Get-Content -Raw -LiteralPath $servicePath | ConvertFrom-Json
    $ForegroundProcess = @($service.foregroundProcesses)
    if (!$ForegroundProcess -or $null -in $ForegroundProcess) { throw 'Configure at least one Windows foreground process.' }
}
$names = @($ForegroundProcess | ForEach-Object { $_.Trim() -replace '\.exe$', '' })
if ($names -contains '') { throw 'Each foreground process entry must name a Windows executable.' }

if (-not ('VertinForegroundWindow' -as [type])) {
    Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class VertinForegroundWindow {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
}
'@
}

$lastReported = $null
$lastReportTime = [datetime]::MinValue
do {
    $window = [VertinForegroundWindow]::GetForegroundWindow()
    $owner = [uint32]0
    if ($window -ne [IntPtr]::Zero -and [VertinForegroundWindow]::GetWindowThreadProcessId($window, [ref]$owner)) {
        $foreground = Get-Process -Id $owner -ErrorAction SilentlyContinue
        if ($foreground) {
            $occupied = $names -contains $foreground.ProcessName
            if ($Once -or $occupied -ne $lastReported -or [datetime]::UtcNow - $lastReportTime -ge [timespan]::FromSeconds(30)) {
                $flag = '--foreground=' + $occupied.ToString().ToLowerInvariant()
                & $nodePath $reporter $workbenchPath $servicePath --once $flag
                if ($LASTEXITCODE -eq 0) {
                    $lastReported = $occupied
                    $lastReportTime = [datetime]::UtcNow
                } elseif ($Once) {
                    exit $LASTEXITCODE
                }
            }
        }
    }
    if ($Once) {
        if ($null -eq $lastReported) { throw 'No observable foreground window in this desktop session.' }
        exit 0
    }
    Start-Sleep -Milliseconds 2000
} while ($true)
