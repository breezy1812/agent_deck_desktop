@echo off
rem Switch to the Rust version, or update it. Settings are taken over on its first start.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Install.ps1" -Launch
pause
