param(
    [Parameter(Mandatory)] [string] $NodePath,
    [Parameter(Mandatory)] [string] $ScriptPath,
    [Parameter(Mandatory)] [string] $PlanPath,
    [Parameter(Mandatory)] [string] $SelectionPath
)

$ErrorActionPreference = 'Stop'
$lock = [IO.File]::Open($SelectionPath + '.lock', 'OpenOrCreate', 'ReadWrite', 'None')
try {
    $env:MUSE_HARNESS_SWITCH_LOCKED = 'Vertin'
    & $NodePath $ScriptPath $PlanPath
    exit $LASTEXITCODE
} finally {
    $lock.Dispose()
}
