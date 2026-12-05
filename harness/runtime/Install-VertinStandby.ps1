[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [Parameter(Mandatory)] [string] $WorkbenchSettings,
    [Parameter(Mandatory)] [string] $ServiceSettings,
    [string] $WorkerSettings,
    [PSCredential] $Credential,
    [switch] $Desktop,
    [string] $TaskName = 'Sonetto Vertin Standby'
)

$ErrorActionPreference = 'Stop'
if ($Desktop) {
    if (!$WorkerSettings) { throw 'The Desktop task requires dedicated worker settings.' }
    if ($Credential) { throw 'The Desktop task uses the current interactive Windows account.' }
    if (!$PSBoundParameters.ContainsKey('TaskName')) { $TaskName += ' Desktop' }
}
$workbenchPath = (Resolve-Path -LiteralPath $WorkbenchSettings).Path
$servicePath = (Resolve-Path -LiteralPath $ServiceSettings).Path
$standbyPath = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot 'windows-standby.mjs')).Path
$nodePath = (Get-Command node.exe).Source

if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    throw "A task named '$TaskName' already exists. Choose a separate name or inspect the existing task."
}

$mode = if ($Desktop) { '--desktop' } else { '--startup' }
$arguments = '"{0}" "{1}" "{2}" {3}' -f $standbyPath, $workbenchPath, $servicePath, $mode
if ($WorkerSettings) {
    $workerPath = (Resolve-Path -LiteralPath $WorkerSettings).Path
    $arguments += ' --worker "{0}"' -f $workerPath
}
$action = New-ScheduledTaskAction -Execute $nodePath -Argument $arguments -WorkingDirectory $PSScriptRoot
$account = [Security.Principal.WindowsIdentity]::GetCurrent()
$trigger = if ($Desktop) { New-ScheduledTaskTrigger -AtLogOn -User $account.Name } else { New-ScheduledTaskTrigger -AtStartup }
$options = @{
    StartWhenAvailable = $true
    MultipleInstances = 'IgnoreNew'
    AllowStartIfOnBatteries = $true
    DontStopIfGoingOnBatteries = $true
    ExecutionTimeLimit = [TimeSpan]::Zero
    RestartCount = 3
    RestartInterval = [TimeSpan]::FromMinutes(1)
}
$settings = New-ScheduledTaskSettingsSet @options

if ($Desktop) {
    if ($PSCmdlet.ShouldProcess($TaskName, 'Register the Vertin desktop worker at sign-in')) {
        $task = @{
            TaskName = $TaskName
            Action = $action
            Trigger = $trigger
            Settings = $settings
            Principal = New-ScheduledTaskPrincipal -UserId $account.Name -LogonType Interactive -RunLevel Limited
            Description = 'Start the Vertin worker for tasks that require the Windows desktop.'
        }
        Register-ScheduledTask @task
    }
} elseif ($PSCmdlet.ShouldProcess($TaskName, 'Register Vertin standby at startup')) {
    $principal = [Security.Principal.WindowsPrincipal]::new($account)
    if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Creating a Windows startup task requires an administrator PowerShell window.'
    }
    if (!$Credential) {
        throw 'Supply the Windows account credential for an account that can read the settings and use the paired SSH connection before login.'
    }
    $task = @{
        TaskName = $TaskName
        Action = $action
        Trigger = $trigger
        Settings = $settings
        User = $Credential.UserName
        Password = $Credential.GetNetworkCredential().Password
        RunLevel = 'Limited'
        Description = 'Report Vertin host presence and start the configured project executor at Windows startup.'
    }
    Register-ScheduledTask @task
}
