# Run from an extracted AgentDeckPreview.zip. No elevation or changes to the classic launcher.
[CmdletBinding(DefaultParameterSetName='Install')]
param(
    [Parameter(ParameterSetName='Install')][switch]$Startup,
    [Parameter(ParameterSetName='Install')][switch]$Demo,
    [Parameter(Mandatory,ParameterSetName='Rollback')][switch]$Rollback,
    [Parameter(Mandatory,ParameterSetName='Uninstall')][switch]$Uninstall,
    [switch]$Sandbox
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

if ($Sandbox) {
    # Test paths must be siblings of this script. Never consult Windows shortcut folders.
    $base = Join-Path $PSScriptRoot '.sandbox'
    $programs = Join-Path $base 'Menu'
    $startupFolder = Join-Path $base 'Startup'
} else {
    $base = [Environment]::GetFolderPath('LocalApplicationData')
    $programs = [Environment]::GetFolderPath('Programs')
    $startupFolder = [Environment]::GetFolderPath('Startup')
}
$homeDir = Join-Path $base 'Programs\AgentDeckPreview'
$menu = Join-Path $programs 'Agent Deck Preview.lnk'
$login = Join-Path $startupFolder 'Agent Deck Preview.lnk'
$assets = @('adk-preview.exe','adk-backend','WebView2Loader.dll','LICENSE','VERSION','docs\rust-preview.md',
    'preview\server.py','preview\demo-agent-deck.py','preview\sessions.json','preview\index.html',
    'wsl\static\desktop.css','wsl\static\desktop.js','wsl\static\chat.html','wsl\static\appearance.js')
$folders = @('docs','preview','wsl','wsl\static')
$slots = @((Join-Path $homeDir 'A'), (Join-Path $homeDir 'B'))
$targets = @($slots | ForEach-Object { Join-Path $_ 'adk-preview.exe' })
$shell = New-Object -ComObject WScript.Shell

function Assert-PlainPath([string]$Path) {
    $existing = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
    if ($existing -and ($existing.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Refusing linked install path: $Path"
    }
}

function Get-PreviewLink([string]$Path) {
    Assert-PlainPath $Path
    if (!(Test-Path -LiteralPath $Path)) { return }
    $shortcut = $shell.CreateShortcut($Path)
    if ($shortcut.TargetPath -notin $targets) { throw "Unrelated shortcut exists: $Path" }
    return $shortcut
}

function Set-PreviewLink([string]$Path, [string]$Target, [string]$Flags) {
    if (!$Target) {
        if (Get-PreviewLink $Path) { Remove-Item -LiteralPath $Path }
        return
    }
    $parent = Split-Path -Parent $Path
    [IO.Directory]::CreateDirectory($parent) | Out-Null
    $temp = Join-Path $parent ([guid]::NewGuid().ToString('N') + '.lnk')
    try {
        $shortcut = $shell.CreateShortcut($temp)
        $shortcut.TargetPath = $Target
        $shortcut.WorkingDirectory = Split-Path -Parent $Target
        $shortcut.Arguments = $Flags
        $shortcut.Save()
        if (Get-PreviewLink $Path) { [IO.File]::Replace($temp, $Path, "$temp.bak"); [IO.File]::Delete("$temp.bak") }
        else { [IO.File]::Move($temp, $Path) }
    } finally {
        if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) }
    }
}

function Test-Ready([string]$Path) {
    $marker = Join-Path $Path '.ready'
    return [IO.File]::Exists($marker) -and [IO.File]::ReadAllText($marker) -eq 'AgentDeckPreview'
}

# Anything that this installer did not put there.
function Get-UnknownItem([string]$Path) {
    if (!(Test-Path -LiteralPath $Path)) { return }
    Get-ChildItem -LiteralPath $Path -Recurse -Force |
        ForEach-Object { $_.FullName.Substring($Path.Length + 1) } |
        Where-Object { $_ -notin ($assets + $folders + '.ready') }
}

function Remove-PreviewSlot([string]$Path) {
    if ($Path -notin $slots) { throw 'Invalid slot' }
    if (!(Test-Path -LiteralPath $Path)) { return }
    foreach ($file in $assets) {
        $dest = Join-Path $Path $file
        if ([IO.File]::Exists($dest)) { [IO.File]::Delete($dest) }
    }
    # Last, and only when nothing unknown remains, so an interrupted removal can be repeated.
    if (!(Get-UnknownItem $Path)) { [IO.File]::Delete((Join-Path $Path '.ready')) }
    foreach ($dir in 'wsl\static','wsl','preview','docs','.') {
        $dest = Join-Path $Path $dir
        if ([IO.Directory]::Exists($dest) -and ![IO.Directory]::GetFileSystemEntries($dest).Length) {
            [IO.Directory]::Delete($dest)
        }
    }
}

Assert-PlainPath $homeDir
foreach ($slot in $slots) {
    Assert-PlainPath $slot
    foreach ($rel in $folders + $assets + '.ready') { Assert-PlainPath (Join-Path $slot $rel) }
    # An interrupted install has no marker yet. Accept it if it holds nothing but our own files.
    if ((Test-Path -LiteralPath $slot) -and !(Test-Ready $slot) -and (Get-UnknownItem $slot)) {
        throw "Unrecognized files at $slot"
    }
}
if (Get-Process -Name 'adk-preview' -ErrorAction SilentlyContinue | Where-Object { $_.Path -in $targets }) {
    throw 'Quit Agent Deck Preview using the tray before continuing.'
}
$current = Get-PreviewLink $menu
$oldLogin = Get-PreviewLink $login
if ($Uninstall) {
    Set-PreviewLink $login '' ''
    Set-PreviewLink $menu '' ''
    foreach ($slot in $slots) { Remove-PreviewSlot $slot }
    if ([IO.Directory]::Exists($homeDir) -and ![IO.Directory]::GetFileSystemEntries($homeDir).Length) {
        [IO.Directory]::Delete($homeDir)
    }
    foreach ($slot in $slots) {
        if (Test-Path -LiteralPath $slot) { Write-Warning "Kept files that do not belong to the preview in $slot" }
    }
    Write-Output 'Removed preview binaries and shortcuts. Preferences and WebView2 data were preserved.'
    return
}
$index = if ($current -and $current.TargetPath -eq $targets[0]) { 1 } else { 0 }
$next = $slots[$index]
$exe = $targets[$index]
if ($Rollback) {
    if (!$current -or !(Test-Ready $next)) { throw 'No alternate version available.' }
    foreach ($file in $assets) {
        if (![IO.File]::Exists((Join-Path $next $file))) { throw "Incomplete rollback version: $file" }
    }
    $Demo = $current.Arguments -eq '--wsl'
    $Startup = [bool]$oldLogin
} else {
    foreach ($file in $assets) {
        $src = Join-Path $PSScriptRoot $file
        if (![IO.File]::Exists($src)) { throw "Incomplete package: $file" }
    }
    if (Test-Path -LiteralPath $next) { Remove-PreviewSlot $next }
    if (Test-Path -LiteralPath $next) { throw "Unexpected files remain in $next" }
    try {
        foreach ($folder in $folders) { [IO.Directory]::CreateDirectory((Join-Path $next $folder)) | Out-Null }
        foreach ($file in $assets) {
            [IO.File]::Copy((Join-Path $PSScriptRoot $file), (Join-Path $next $file))
        }
        [IO.File]::WriteAllText((Join-Path $next '.ready'), 'AgentDeckPreview')
    } catch {
        Remove-PreviewSlot $next
        throw
    }
}
$flags = if ($Demo) { '--wsl' } else { '' }
try {
    if ($Startup) { Set-PreviewLink $login $exe ("--background $flags".Trim()) }
    else { Set-PreviewLink $login '' '' }
    Set-PreviewLink $menu $exe $flags
} catch {
    if ($oldLogin) { Set-PreviewLink $login $oldLogin.TargetPath $oldLogin.Arguments }
    else { Set-PreviewLink $login '' '' }
    throw
}
Write-Output "Agent Deck Preview is ready at $exe"
