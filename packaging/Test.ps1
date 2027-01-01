# Exercise the distribution with dummy binaries. All shortcuts stay in the temporary tree.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$root = Split-Path -Parent $PSScriptRoot
$temp = Join-Path $PSScriptRoot ('test-' + [guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($temp) | Out-Null
try {
    foreach ($rel in 'packaging\Build.ps1','packaging\Install.ps1','packaging\Install.cmd','packaging\Uninstall.cmd','packaging\README.md','LICENSE','VERSION','docs\rust-preview.md',
        'preview\server.py','preview\demo-agent-deck.py','preview\sessions.json','preview\index.html',
        'wsl\static\desktop.css','wsl\static\desktop.js','wsl\static\chat.html','wsl\static\appearance.js') {
        $dest = Join-Path $temp $rel
        [IO.Directory]::CreateDirectory((Split-Path -Parent $dest)) | Out-Null
        [IO.File]::Copy((Join-Path $root $rel), $dest)
    }
    $backend = Join-Path $temp 'crates\backend\target\release'
    [IO.Directory]::CreateDirectory($backend) | Out-Null
    [IO.File]::WriteAllText((Join-Path $backend 'adk-backend'), 'test linux binary')
    $loader = Join-Path $temp 'target\release\build\webview2-com-sys-123\out\x64'
    [IO.Directory]::CreateDirectory($loader) | Out-Null
    [IO.File]::WriteAllText((Join-Path $loader 'WebView2Loader.dll'), 'test')
    [IO.File]::WriteAllText((Join-Path $temp 'target\release\adk-preview.exe'), 'first')
    $zip = & (Join-Path $temp 'packaging\Build.ps1')
    # Exercise replacing an earlier ZIP.
    $zip = & (Join-Path $temp 'packaging\Build.ps1')
    $folder = Join-Path $temp 'extracted'
    [IO.Compression.ZipFile]::ExtractToDirectory($zip, $folder)
    $install = Join-Path $folder 'Install.ps1'
    $sandbox = Join-Path $folder '.sandbox'
    $menu = Join-Path $sandbox 'Menu\Agent Deck (Rust).lnk'
    $login = Join-Path $sandbox 'Startup\Agent Deck (Rust).lnk'
    $shell = New-Object -ComObject WScript.Shell
    & $install -Sandbox
    if ((Test-Path $login) -or ![IO.File]::Exists($menu)) { throw 'Wrong first install shortcuts' }
    if ($shell.CreateShortcut($menu).Arguments -ne '--live') { throw 'Wrong default mode' }
    [IO.File]::WriteAllText((Join-Path $folder 'adk-preview.exe'), 'second')
    & $install -Sandbox -Demo -Startup
    if ($shell.CreateShortcut($login).Arguments -ne '--background --wsl') { throw 'Wrong startup arguments' }
    if ([IO.File]::ReadAllText($shell.CreateShortcut($menu).TargetPath) -ne 'second') { throw 'Update failed' }
    & $install -Sandbox -Rollback
    if ([IO.File]::ReadAllText($shell.CreateShortcut($menu).TargetPath) -ne 'first') { throw 'Rollback failed' }
    if ($shell.CreateShortcut($menu).Arguments -ne '--wsl' -or !(Test-Path $login)) { throw 'Rollback changed the options' }
    # Partial packages must leave the selected application and fallback intact.
    [IO.File]::Delete((Join-Path $folder 'preview\index.html'))
    $failed = $false
    try { & $install -Sandbox } catch { $failed = $_.Exception.Message -like 'Incomplete package*' }
    if (!$failed -or [IO.File]::ReadAllText($shell.CreateShortcut($menu).TargetPath) -ne 'first') { throw 'Invalid upgrade changed the active version' }
    & $install -Sandbox -Rollback
    if ([IO.File]::ReadAllText($shell.CreateShortcut($menu).TargetPath) -ne 'second') { throw 'Lost rollback version' }
    # An update that stops at a locked file must be repeatable, and keep the active version.
    [IO.File]::WriteAllText((Join-Path $folder 'preview\index.html'), 'restored')
    $slots = Join-Path $sandbox 'Programs\AgentDeckPreview'
    $lock = [IO.File]::Open((Join-Path $slots 'A\WebView2Loader.dll'), 'Open', 'Read', 'Read')
    $failed = $false
    try { & $install -Sandbox } catch { $failed = $true } finally { $lock.Dispose() }
    if (!$failed -or [IO.File]::ReadAllText($shell.CreateShortcut($menu).TargetPath) -ne 'second') { throw 'Interrupted update changed the active version' }
    $failed = $false
    try { & $install -Sandbox -Rollback } catch { $failed = $_.Exception.Message -like 'Incomplete rollback version*' }
    if (!$failed) { throw 'Rolled back to an incomplete version' }
    [IO.File]::WriteAllText((Join-Path $folder 'adk-preview.exe'), 'third')
    & $install -Sandbox
    if ([IO.File]::ReadAllText($shell.CreateShortcut($menu).TargetPath) -ne 'third') { throw 'Could not repeat an interrupted update' }
    # Killed while copying: no marker yet.
    [IO.File]::Delete((Join-Path $slots 'B\.ready'))
    [IO.File]::Delete((Join-Path $slots 'B\VERSION'))
    & $install -Sandbox
    if (![IO.File]::Exists((Join-Path $slots 'B\.ready'))) { throw 'Could not replace a partial copy' }
    # Files of someone else are never deleted, with or without the marker.
    $foreign = Join-Path $slots 'A\notes.txt'
    [IO.File]::WriteAllText($foreign, 'mine')
    $failed = $false
    try { & $install -Sandbox } catch { $failed = $_.Exception.Message -like 'Unexpected files remain*' }
    if (!$failed -or ![IO.File]::Exists($foreign)) { throw 'Foreign file was not protected' }
    [IO.File]::Delete((Join-Path $slots 'A\.ready'))
    $failed = $false
    try { & $install -Sandbox } catch { $failed = $_.Exception.Message -like 'Unrecognized files*' }
    if (!$failed -or ![IO.File]::Exists($foreign)) { throw 'Unmarked folder was not protected' }
    [IO.File]::Delete($foreign)
    & $install -Sandbox -Uninstall
    if ((Test-Path $menu) -or (Test-Path $login) -or (Test-Path (Join-Path $sandbox 'Programs\AgentDeckPreview'))) { throw 'Removal failed' }
    # Only one version was ever installed.
    & $install -Sandbox
    & $install -Sandbox -Uninstall
    if (Test-Path $slots) { throw 'Removal of a single version failed' }
    # Starting at login moves from the PowerShell version to this one, and back.
    $classic = Join-Path $sandbox 'Startup\Agent Deck.lnk'
    function New-Login([string]$Flags) {
        $link = $shell.CreateShortcut($classic)
        $link.TargetPath = "$env:SystemRoot\System32\wscript.exe"
        $link.Arguments = $Flags
        $link.Save()
    }
    New-Login '"C:\x\AgentDeckDesktop.vbs" -Background'
    $before = [IO.File]::ReadAllBytes($classic)
    & $install -Sandbox
    if ((Test-Path $classic) -or $shell.CreateShortcut($login).Arguments -ne '--background --live') { throw 'Login was not taken over' }
    Remove-Item -LiteralPath $login
    & $install -Sandbox
    if (Test-Path $login) { throw 'An update turned login startup on again' }
    & $install -Sandbox -Uninstall
    if ((Test-Path $login) -or (Compare-Object $before ([IO.File]::ReadAllBytes($classic)))) { throw 'The old login shortcut was not restored' }
    New-Login 'something else'
    & $install -Sandbox
    if (!(Test-Path $classic) -or (Test-Path $login)) { throw 'Touched an unrelated shortcut' }
    & $install -Sandbox -Uninstall
    Write-Output 'Package, install, update, startup, rollback and uninstall passed in sandbox.'
} finally {
    $actual = (Resolve-Path -LiteralPath $temp).Path
    if ((Split-Path -Parent $actual) -eq $PSScriptRoot -and (Split-Path -Leaf $actual) -match '^test-[a-f0-9]{32}$') {
        Remove-Item -LiteralPath $actual -Recurse -Force
    }
}
