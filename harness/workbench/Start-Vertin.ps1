param([string] $Settings = (Join-Path $PSScriptRoot '..\..\data\native-workbench\workbench.json'))
$ErrorActionPreference = 'Stop'
$Settings = (Resolve-Path -LiteralPath $Settings).Path
$cfg = Get-Content -Raw -LiteralPath $Settings | ConvertFrom-Json
$node = (Get-Command node.exe -ErrorAction Stop).Source
$origin = [uri]$cfg.origin
if ($origin.Host -ne '127.0.0.1' -or $origin.Scheme -ne 'http') { throw 'Expected a local project endpoint.' }
function ProjectReady {
    try {
        $response = Invoke-RestMethod ($cfg.origin + '/v1/sessions') -TimeoutSec 3
        return [bool]($response.sessions | Where-Object title -eq ('Vertin · ' + $cfg.project))
    } catch { return $false }
}
if ($cfg.sshHost -and !(ProjectReady)) {
    $ssh = (Get-Command ssh.exe).Source
    $port = $origin.Port
    if ($cfg.sshHost -notmatch '^[a-zA-Z0-9][a-zA-Z0-9_.-]*$' -or
        $cfg.serverDirectory -notmatch '^/[a-zA-Z0-9/_.-]+$') { throw 'Invalid SSH project settings.' }
    $listener = Get-NetTCPConnection -State Listen -LocalAddress '127.0.0.1' -LocalPort $port -ErrorAction SilentlyContinue
    if (!$listener) {
        Start-Process $ssh -WindowStyle Hidden -ArgumentList @('-NT','-o','BatchMode=yes','-o','ExitOnForwardFailure=yes','-L',
            "127.0.0.1:${port}:127.0.0.1:${port}",$cfg.sshHost)
    }
    $remoteStart = "cd $($cfg.serverDirectory) && (flock -n .service.lock node start.mjs >> service.log 2>&1 < /dev/null &)"
    & $ssh -T -o BatchMode=yes $cfg.sshHost $remoteStart
    if ($LASTEXITCODE) { throw 'Could not start the project service.' }
    for ($i=0; $i -lt 20 -and !(ProjectReady); $i++) { Start-Sleep -Milliseconds 500 }
}
if (!(ProjectReady)) { throw 'The selected Vertin project is unavailable.' }
if ($cfg.workerScript) {
    $script = (Resolve-Path -LiteralPath $cfg.workerScript).Path
    $workers = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
        $_.CommandLine -and $_.CommandLine.Replace('/','\').IndexOf($script,[StringComparison]::OrdinalIgnoreCase) -ge 0
    }
    if (!$workers) {
        $logDir = Split-Path -Parent $script
        Start-Process $node -WindowStyle Hidden -WorkingDirectory $logDir -ArgumentList ('"' + $script + '"') `
            -RedirectStandardOutput (Join-Path $logDir 'vertin.log') -RedirectStandardError (Join-Path $logDir 'vertin-error.log')
    }
}
& $node (Join-Path $PSScriptRoot 'open.mjs') $Settings
exit $LASTEXITCODE
