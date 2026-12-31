# Agent Deck Preview for Windows x64

Extract the entire archive before launching. Requires Windows 10/11, WebView2 Runtime and Python 3.7+ on PATH for the default fixture. The WSL demo needs a default Linux distro with python3, bash, tmux and the Windows drive mounted under /mnt. No administrator rights are needed.

- Portable preview: run adk-preview.exe in the extracted folder.
- Local demo: run adk-preview.exe --wsl with an isolated demonstration command. See docs/rust-preview.md for the limitations. Do not use a real profile for isolated testing.
- Install or update: run the following in Windows PowerShell from the extracted folder. The first command installs the static fixture, the second selects the WSL demo and enables login startup. Run only the variant you want. Repeat the desired options on updates.

    .\Install.ps1

    .\Install.ps1 -Startup -Demo

Open **Agent Deck Preview** in the Start menu. The installed application lives under %LOCALAPPDATA%\Programs\AgentDeckPreview. Close any running preview from the tray before changing versions. Each update keeps the previously active version. Start menu and optional login shortcuts switch together. The legacy Agent Deck shortcuts and installation are independent.

- Switch to the other installed version, keeping current options: .\Install.ps1 -Rollback
- Remove both installed versions and preview shortcuts: .\Install.ps1 -Uninstall

Keep this extracted installer for later rollback and removal. Removal preserves personal settings, WebView2 data, notification registration, and WSL caches. This development package is unsigned. Use only trusted builds. If Windows policy blocks unsigned scripts, follow your organization's software policy.

Optional Rust frontend: run adk-preview.exe --wsl --rust-proxy. The included Linux x64 binary handles static files and desktop commands. WSL Python 3 is still required.

To import selected legacy settings, close the preview and run adk-preview.exe --migrate-settings. This replaces preview settings.json without copying tokens or selecting a real profile.
