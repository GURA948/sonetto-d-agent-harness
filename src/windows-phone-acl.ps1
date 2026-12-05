param(
    [Parameter(Mandatory = $true)][string] $DataDir,
    [Parameter(Mandatory = $true)][string] $ControlDir,
    [Parameter(Mandatory = $true)][string] $Database,
    [string] $HandoffDir = '',
    [string] $CredentialFile = ''
)

$ErrorActionPreference = 'Stop'

try {
    $currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $trusted = @($currentSid, 'S-1-5-18', 'S-1-5-32-544')
    $trustedOwners = @($trusted) + ([Security.Principal.NTAccount]::new('NT SERVICE', 'TrustedInstaller')).Translate([Security.Principal.SecurityIdentifier]).Value
    $volume = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($DataDir))
    if ($volume.DriveType -ne [IO.DriveType]::Fixed -or $volume.DriveFormat -ne 'NTFS') { throw 'unsupported volume' }

    function Get-CheckedAcl([string] $path) {
        $attributes = [IO.File]::GetAttributes($path)
        if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'reparse point' }
        $isDirectory = ($attributes -band [IO.FileAttributes]::Directory) -ne 0
        $acl = if ($isDirectory) { [IO.Directory]::GetAccessControl($path) } else { [IO.File]::GetAccessControl($path) }
        $raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
        if ($null -eq $raw.DiscretionaryAcl -or $raw.DiscretionaryAcl.Count -eq 0) { throw 'missing dacl' }
        return @{ Acl = $acl; Raw = $raw; IsDirectory = $isDirectory }
    }

    function Assert-Private([string] $path, [bool] $directory, [bool] $protected) {
        $info = Get-CheckedAcl $path
        if ($info.IsDirectory -ne $directory -or $info.Raw.Owner.Value -ne $currentSid -or
            ($protected -and -not $info.Acl.AreAccessRulesProtected)) { throw 'private path owner or type' }
        $ownerFull = $false
        $ownerFileInheritance = $false
        foreach ($ace in $info.Raw.DiscretionaryAcl) {
            if ($ace -isnot [Security.AccessControl.CommonAce] -or $ace.IsCallback -or
                $ace.AceQualifier -ne [Security.AccessControl.AceQualifier]::AccessAllowed -or
                $ace.SecurityIdentifier.Value -notin $trusted) { throw 'untrusted private access' }
            if ($ace.SecurityIdentifier.Value -eq $currentSid -and
                ([int]$ace.AceFlags -band [int][Security.AccessControl.AceFlags]::InheritOnly) -eq 0 -and
                ($ace.AccessMask -band 0x1f01ff) -eq 0x1f01ff) { $ownerFull = $true }
            if ($ace.SecurityIdentifier.Value -eq $currentSid -and
                ([int]$ace.AceFlags -band [int][Security.AccessControl.AceFlags]::ObjectInherit) -ne 0 -and
                ($ace.AccessMask -band 0x1f01ff) -eq 0x1f01ff) { $ownerFileInheritance = $true }
        }
        if (-not $ownerFull -or ($directory -and -not $ownerFileInheritance)) { throw 'owner lacks full access or file inheritance' }
    }

    Assert-Private $DataDir $true $true
    Assert-Private $ControlDir $true $false
    Assert-Private $Database $false $false
    if ($HandoffDir) { Assert-Private $HandoffDir $true $false }
    if ($CredentialFile) { Assert-Private $CredentialFile $false $false }

    # Untrusted owners or delete-child/write-DACL rights on an ancestor permit
    # replacing the protected directory despite its own DACL.
    $parent = [IO.Directory]::GetParent($DataDir)
    while ($null -ne $parent) {
        $info = Get-CheckedAcl $parent.FullName
        if ($info.Raw.Owner.Value -notin $trustedOwners) { throw 'untrusted ancestor owner' }
        foreach ($ace in $info.Raw.DiscretionaryAcl) {
            if ($ace -isnot [Security.AccessControl.CommonAce] -or $ace.IsCallback) { throw 'unsupported ancestor ace' }
            if ($ace.AceQualifier -eq [Security.AccessControl.AceQualifier]::AccessAllowed -and
                $ace.SecurityIdentifier.Value -notin $trusted -and
                ([int]$ace.AceFlags -band [int][Security.AccessControl.AceFlags]::InheritOnly) -eq 0 -and
                ($ace.AccessMask -band 0x500d0040) -ne 0) { throw 'untrusted ancestor replacement' }
        }
        $parent = $parent.Parent
    }
    exit 0
} catch {
    [Console]::Error.WriteLine('phone_installation_directory_unsafe')
    exit 1
}
