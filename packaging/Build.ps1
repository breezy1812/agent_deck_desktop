# Assemble only the named release assets. Never include runtime settings, logs or tokens.
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$root = Split-Path -Parent $PSScriptRoot
$release = Join-Path $root 'target\release'
$loader = Get-ChildItem -LiteralPath (Join-Path $release 'build') -Filter WebView2Loader.dll -File -Recurse |
    Where-Object { $_.FullName -like '*\webview2-com-sys*\out\x64\WebView2Loader.dll' } |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (!$loader) { throw 'Missing x64 WebView2Loader.dll. Build the Windows release first.' }
$output = Join-Path $root 'target\package'
[IO.Directory]::CreateDirectory($output) | Out-Null
$archive = Join-Path $output 'AgentDeckPreview.zip'
$temp = Join-Path $output ([guid]::NewGuid().ToString('N') + '.zip')
$zip = [IO.Compression.ZipFile]::Open($temp, 'Create')
try {
    $assets = @{
        'adk-backend' = Join-Path $root 'crates\backend\target\release\adk-backend'
        'adk-preview.exe' = Join-Path $release 'adk-preview.exe'
        'WebView2Loader.dll' = $loader.FullName
        'Install.ps1' = Join-Path $PSScriptRoot 'Install.ps1'
        'Install.cmd' = Join-Path $PSScriptRoot 'Install.cmd'
        'Uninstall.cmd' = Join-Path $PSScriptRoot 'Uninstall.cmd'
        'README.md' = Join-Path $PSScriptRoot 'README.md'
    }
    foreach ($file in 'LICENSE','VERSION','docs/rust-preview.md','preview/server.py','preview/demo-agent-deck.py',
        'preview/sessions.json','preview/index.html','wsl/static/desktop.css','wsl/static/desktop.js',
        'wsl/static/chat.html','wsl/static/appearance.js') {
        $assets[$file] = Join-Path $root $file
    }
    foreach ($name in $assets.Keys) {
        [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $assets[$name], $name) | Out-Null
    }
} finally {
    $zip.Dispose()
}
if ([IO.File]::Exists($archive)) { [IO.File]::Replace($temp, $archive, "$temp.bak"); [IO.File]::Delete("$temp.bak") }
else { [IO.File]::Move($temp, $archive) }
Write-Output $archive
