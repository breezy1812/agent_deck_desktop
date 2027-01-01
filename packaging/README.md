# Agent Deck (Rust) for Windows x64

Extract the entire archive first. Requires Windows 10/11, the WebView2 Runtime, and a default WSL distro with agent-deck, python3, bash and tmux. No administrator rights are needed.

## Switch to it

1. Run **Install.cmd**. It installs to %LOCALAPPDATA%\Programs\AgentDeckPreview, adds **Agent Deck (Rust)** to the Start menu and opens it. If the PowerShell version started at login, this one does so instead.
2. Quit the PowerShell version from its tray icon. While both run, every notification appears twice.

The first start takes over the settings of the PowerShell version, including the profile. Afterwards edit them from the tray menu. To update, quit from the tray and run the Install.cmd of the newer archive.

## Go back

Quit from the tray, then run **Uninstall.cmd**. The PowerShell version, which was never changed, starts at login again if it did before. Personal settings, WebView2 data, notification registration and WSL caches are kept.

## Options

Run these in Windows PowerShell from the extracted folder.

- Return to the previously installed version: .\Install.ps1 -Rollback
- Start at login: .\Install.ps1 -Startup, or use the tray menu
- Install the isolated demonstration instead: .\Install.ps1 -Demo

Without installing, run adk-preview.exe --live for daily use, --wsl for the demonstration, or no option for static sample data (needs Python 3.7+ on PATH). --rust-proxy selects the optional Linux x64 frontend. WSL Python 3 is still required. See docs/rust-preview.md for the limitations.

This development package is unsigned. Use only trusted builds. If Windows policy blocks unsigned scripts, follow your organization's software policy.
