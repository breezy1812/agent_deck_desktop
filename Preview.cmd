@echo off
setlocal
cd /d "%~dp0"
if exist "target\tools\cargo\bin\cargo.exe" (
  set "CARGO_HOME=%CD%\target\tools\cargo"
  set "RUSTUP_HOME=%CD%\target\tools\rustup"
  set "PATH=%CD%\target\tools\cargo\bin;%CD%\target\mingw64\bin;%PATH%"
)
set "CARGO_BUILD_JOBS=4"
cargo build --locked -p adk-preview || exit /b 1
rustc -vV | findstr /c:"host: x86_64-pc-windows-gnu" >nul
if errorlevel 1 goto built
python -I -B preview\loader.py || exit /b 1
:built
set "PATH=%CD%\target\debug;%PATH%"
rem Leave through labels: PowerShell sees "exit /b 1" inside parentheses as success.
if /i "%~1"=="--test" goto test
if /i "%~1"=="--test-wsl" goto test_wsl
if /i "%~1"=="--test-backend" goto test_backend
target\debug\adk-preview.exe %* && exit /b 0
pause
exit /b 1

:test
cargo fmt --all --check || exit /b 1
python -I -B preview\test_server.py -v || exit /b 1
cargo test --workspace --locked || exit /b 1
target\debug\adk-preview.exe --smoke || exit /b 1
exit /b 0

:test_wsl
wsl.exe -e python3 -I -B preview/test_proxy.py || exit /b 1
cargo test --locked -p adk-watcher -- --ignored || exit /b 1
target\debug\adk-preview.exe --smoke --wsl || exit /b 1
exit /b 0

:test_backend
target\debug\adk-preview.exe --smoke --wsl --rust-proxy || exit /b 1
exit /b 0
