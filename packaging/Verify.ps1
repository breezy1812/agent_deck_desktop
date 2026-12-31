# Run from any directory. This does not install the preview.
[CmdletBinding()]
param([switch]$RealProfileTest, [switch]$Audit)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$originalPath = $env:PATH
$originalCargo = $env:CARGO_HOME
$originalRustup = $env:RUSTUP_HOME
$originalJobs = $env:CARGO_BUILD_JOBS
function Invoke-Checked([string]$Program, [string[]]$Flags) {
    & $Program @Flags
    if ($LASTEXITCODE -ne 0) { throw "$Program failed ($LASTEXITCODE)" }
}
Push-Location $root
try {
    if (Test-Path -LiteralPath 'target\tools\cargo\bin\cargo.exe') {
        $env:CARGO_HOME = "$root\target\tools\cargo"
        $env:RUSTUP_HOME = "$root\target\tools\rustup"
        $env:PATH = "$env:CARGO_HOME\bin;$root\target\mingw64\bin;$originalPath"
    }
    $env:CARGO_BUILD_JOBS = '4'
    Invoke-Checked cargo @('fmt','--all','--check')
    Invoke-Checked cargo @('clippy','--workspace','--all-targets','--locked','--','-D','warnings')
    Invoke-Checked cargo @('build','--release','--workspace','--locked')
    Invoke-Checked "$env:SystemRoot\System32\wsl.exe" @('-e','bash','crates/backend/verify.sh')
    if ($Audit) {
        $bin = Get-ChildItem -Path 'target/tools/audit/*/cargo-audit.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
        $auditExe = if ($bin) { $bin.FullName } else { 'cargo-audit' }
        Invoke-Checked $auditExe @('audit')
        Invoke-Checked cargo @('fetch','--locked','--manifest-path','crates/backend/Cargo.toml','--target','x86_64-unknown-linux-gnu')
        Invoke-Checked $auditExe @('audit','--no-fetch','--file','crates/backend/Cargo.lock')
    }
    foreach ($mode in '--test','--test-wsl','--test-backend') {
        Invoke-Checked '.\Preview.cmd' @($mode)
    }
    if ($RealProfileTest) {
        Invoke-Checked "$env:SystemRoot\System32\wsl.exe" @('-e','python3','-I','-B','preview/test_real.py')
    }
    & "$PSScriptRoot\Test.ps1"
    & "$PSScriptRoot\Build.ps1"
} finally {
    $env:PATH = $originalPath
    $env:CARGO_HOME = $originalCargo
    $env:RUSTUP_HOME = $originalRustup
    $env:CARGO_BUILD_JOBS = $originalJobs
    Pop-Location
}
