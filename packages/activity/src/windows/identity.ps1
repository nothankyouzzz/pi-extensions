# Per-user identity only. No shell protocol, shortcut, COM server or startup task.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$appId = 'Pi.Activity'
$owner = '@nothankyouzzz/pi-activity'
$registry = [Microsoft.Win32.Registry]::CurrentUser
$path = "Software\Classes\AppUserModelId\$appId"
$folder = [IO.Path]::Combine([Environment]::GetFolderPath('LocalApplicationData'), $appId)
$icon = [IO.Path]::Combine($folder, 'pi.png')

function Set-PiIdentity {
    $existing = $registry.OpenSubKey($path)
    if ($existing) {
        try {
            if ($existing.GetValue('PiOwner') -ne $owner) { throw 'Identity already in use.' }
            $ready = $existing.GetValue('DisplayName') -eq 'Pi' -and $existing.GetValue('IconUri') -eq $icon
        } finally { $existing.Dispose() }
    }
    if ([IO.Directory]::Exists($folder) -and ([IO.File]::GetAttributes($folder) -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Unexpected icon folder.'
    }
    $hasIcon = [IO.File]::Exists($icon)
    if ($hasIcon -and (([IO.File]::GetAttributes($icon) -band [IO.FileAttributes]::ReparsePoint) -or
        ([IO.FileInfo]::new($icon)).Length -ne $png.Length -or
        [Convert]::ToBase64String([IO.File]::ReadAllBytes($icon)) -cne [Convert]::ToBase64String($png))) {
        throw 'Unexpected icon file.'
    }
    if ($operation -eq 'remove') {
        if (!$existing) { return }
        $registry.DeleteSubKey($path, $false)
        if ($hasIcon) { [IO.File]::Delete($icon) }
        # Never recursively remove a user directory.
        try { [IO.Directory]::Delete($folder, $false) } catch [IO.IOException] {}
        return
    }
    if (!$hasIcon) {
        $null = [IO.Directory]::CreateDirectory($folder)
        $file = [IO.File]::Open($icon, 'CreateNew', 'Write', 'None')
        try { $file.Write($png, 0, $png.Length) } finally { $file.Dispose() }
    }
    if (!$ready) {
        $key = $registry.CreateSubKey($path)
        try {
            $key.SetValue('PiOwner', $owner)
            $key.SetValue('IconUri', $icon)
            $key.SetValue('DisplayName', 'Pi')
            $key.SetValue('ShowInSettings', 1, 'DWord')
        } finally { $key.Dispose() }
    }
}
