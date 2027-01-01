@echo off
rem Go back to the PowerShell version. Quit the Rust version from its tray icon first.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Install.ps1" -Uninstall
pause
