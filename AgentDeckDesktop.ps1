#Requires -Version 5.1
<#
.SYNOPSIS
    Agent Deck Desktop：把 WSL 裡的 agent-deck 變成 Windows 桌面程式。

.DESCRIPTION
    - 在 WSL 背景啟動 agent-deck 內建的 Web 介面（agent-deck web），前面加一個小代理，
      注入桌面增強：Terminal 與 Markdown Chat「並排」、拖曳分隔線、點通知切換 session。
    - 用 Microsoft Edge 的 App 模式開成獨立視窗（有自己的工作列圖示，不是瀏覽器分頁）。
    - 系統匣圖示：session 轉成 waiting（等你回覆）時跳通知，點通知直接打開那個 session。

    用法：
      雙擊 Install.cmd                 安裝（開始功能表「Agent Deck」、登入時自動常駐）並啟動
      開始功能表「Agent Deck」         開啟（或叫出）Agent Deck 視窗
      雙擊 Uninstall.cmd               移除

    參數：-Background 只常駐系統匣、不開視窗（登入時自動啟動用）；-Install；-Uninstall

    設定檔：%LOCALAPPDATA%\AgentDeckDesktop\config.json（第一次執行時自動建立）
    記錄檔：%LOCALAPPDATA%\AgentDeckDesktop\desktop.log

    注意：本檔必須以「UTF-8 含 BOM」儲存，否則 Windows PowerShell 5.1 會把中文讀成亂碼。
#>
[CmdletBinding()]
param(
    [switch]$Install,
    [switch]$Uninstall,
    [switch]$Background
)

$ErrorActionPreference = 'Stop'

# =============================================================================
#  常數
# =============================================================================
$AppTitle        = 'Agent Deck Desktop'
$ScriptPath      = $PSCommandPath
$ScriptDir       = Split-Path -Parent $ScriptPath
$WslSrcDir       = Join-Path $ScriptDir 'wsl'
$VbsLauncher     = Join-Path $ScriptDir 'AgentDeckDesktop.vbs'
$DataDir         = Join-Path $env:LOCALAPPDATA 'AgentDeckDesktop'
$ConfigPath      = Join-Path $DataDir 'config.json'
$LogPath         = Join-Path $DataDir 'desktop.log'
$TokenPath       = Join-Path $DataDir 'web-token.txt'
$StatePath       = Join-Path $DataDir 'runtime.json'
$BrowserProfile  = Join-Path $DataDir 'BrowserProfile'
$ShortcutFile    = 'Agent Deck.lnk'
$OldShortcutFile = 'Agent Deck Notifier.lnk'
$StartupDir      = [Environment]::GetFolderPath('Startup')
$ProgramsDir     = [Environment]::GetFolderPath('Programs')
$StartupLnk      = Join-Path $StartupDir $ShortcutFile
$StartMenuLnk    = Join-Path $ProgramsDir $ShortcutFile
$PowerShellExe   = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$MutexName       = 'Local\AgentDeckDesktop'

# 版本號：唯一來源是資料夾裡的 VERSION 檔（也會傳給 WSL 端與網頁，三邊對得起來才知道有沒有更新成功）
$AppVersion = 'dev'
try {
    $v = ([string](Get-Content -LiteralPath (Join-Path $ScriptDir 'VERSION') -Raw -ErrorAction Stop)).Trim()
    if ($v -match '^[0-9A-Za-z][0-9A-Za-z.\-]{0,31}$') { $AppVersion = $v }
} catch { }

# 送到 WSL 的檔案（~/.cache/agent-deck-desktop/ 底下的相對路徑 -> 本機來源）
$BundleFiles = @(
    @{ Rel = 'common.sh';          Src = 'common.sh' },
    @{ Rel = 'desktop.sh';         Src = 'desktop.sh' },
    @{ Rel = 'probe.sh';           Src = 'probe.sh' },
    @{ Rel = 'recall.sh';          Src = 'recall.sh' },
    @{ Rel = 'recall-core.sh';     Src = 'recall-core.sh' },
    @{ Rel = 'adk_proxy.py';       Src = 'adk_proxy.py' },
    @{ Rel = 'static/desktop.js';  Src = 'static\desktop.js' },
    @{ Rel = 'static/desktop.css'; Src = 'static\desktop.css' },
    @{ Rel = 'static/appearance.js'; Src = 'static\appearance.js' },
    @{ Rel = 'static/chat.html';   Src = 'static\chat.html' }
)

$DefaultConfig = [ordered]@{
    Distro            = ''            # WSL 發行版名稱（wsl -l -v 看得到），空白 = 預設發行版
    AgentDeckCommand  = 'agent-deck'  # WSL 內的 agent-deck 指令或完整路徑，例如 ~/.local/bin/agent-deck
    Profile           = ''            # agent-deck profile（等同 agent-deck -p <name>），空白 = default
    PollSeconds       = 3             # 每幾秒檢查一次 session 狀態
    CooldownSeconds   = 5             # 同一個 session 兩次通知的最短間隔
    IgnoreFrom        = @('starting') # 從這些狀態轉成 waiting 時不通知
    WebUI             = $true         # 是否啟動 Web 介面（false = 只做通知）
    Port              = 8440          # Agent Deck 視窗使用的連接埠（代理）
    AgentDeckPort     = 8441          # agent-deck web 本身的連接埠（只在 WSL 內部使用）
    BrowserPath       = ''            # 空白 = 自動找 Microsoft Edge；也可填 chrome.exe 的完整路徑
    OpenWindowOnStart = $true         # 從開始功能表啟動時自動開視窗
    WindowWidth       = 1500
    WindowHeight      = 950
}

# =============================================================================
#  共用函式
# =============================================================================
function Write-Log {
    param([string]$Message)
    try {
        if (-not (Test-Path -LiteralPath $DataDir)) { New-Item -ItemType Directory -Path $DataDir -Force | Out-Null }
        if ((Test-Path -LiteralPath $LogPath) -and ((Get-Item -LiteralPath $LogPath).Length -gt 1MB)) {
            Move-Item -LiteralPath $LogPath -Destination "$LogPath.1" -Force
        }
        $line = '{0:yyyy-MM-dd HH:mm:ss}  {1}{2}' -f (Get-Date), $Message, [Environment]::NewLine
        [System.IO.File]::AppendAllText($LogPath, $line, [System.Text.Encoding]::UTF8)
    } catch { }
}

function ConvertTo-Bool {
    param($Value)
    if ($Value -is [bool]) { return $Value }
    return ([string]$Value) -match '^\s*(1|true|yes|on)\s*$'
}

function Read-Config {
    $cfg = @{}
    foreach ($k in $DefaultConfig.Keys) { $cfg[$k] = $DefaultConfig[$k] }
    try {
        if (-not (Test-Path -LiteralPath $DataDir)) { New-Item -ItemType Directory -Path $DataDir -Force | Out-Null }
        if (Test-Path -LiteralPath $ConfigPath) {
            $raw = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8
            if ($raw -and $raw.Trim()) {
                $json = ConvertFrom-Json -InputObject $raw
                foreach ($p in $json.PSObject.Properties) {
                    if ($cfg.ContainsKey($p.Name) -and $null -ne $p.Value) { $cfg[$p.Name] = $p.Value }
                }
            }
        } else {
            ($DefaultConfig | ConvertTo-Json) | Set-Content -LiteralPath $ConfigPath -Encoding UTF8
        }
    } catch {
        Write-Log "讀取設定檔失敗，改用預設值：$($_.Exception.Message)"
    }
    $cfg.Distro            = ([string]$cfg.Distro).Trim()
    $cfg.AgentDeckCommand  = ([string]$cfg.AgentDeckCommand).Trim()
    if (-not $cfg.AgentDeckCommand) { $cfg.AgentDeckCommand = 'agent-deck' }
    $cfg.Profile           = ([string]$cfg.Profile).Trim()
    $cfg.PollSeconds       = [Math]::Max(1, [int]$cfg.PollSeconds)
    $cfg.CooldownSeconds   = [Math]::Max(0, [int]$cfg.CooldownSeconds)
    $cfg.IgnoreFrom        = @(@($cfg.IgnoreFrom) | Where-Object { $_ } | ForEach-Object { ([string]$_).Trim().ToLowerInvariant() })
    $cfg.WebUI             = ConvertTo-Bool $cfg.WebUI
    $cfg.OpenWindowOnStart = ConvertTo-Bool $cfg.OpenWindowOnStart
    $cfg.Port              = [int]$cfg.Port
    $cfg.AgentDeckPort     = [int]$cfg.AgentDeckPort
    $cfg.BrowserPath       = ([string]$cfg.BrowserPath).Trim()
    $cfg.WindowWidth       = [Math]::Max(600, [int]$cfg.WindowWidth)
    $cfg.WindowHeight      = [Math]::Max(400, [int]$cfg.WindowHeight)
    return $cfg
}

# Web 介面的 token（agent-deck web --token-file 用）。只用十六進位字元，放進 bash 單引號也安全。
function Get-WebToken {
    try {
        if (Test-Path -LiteralPath $TokenPath) {
            $t = ([string](Get-Content -LiteralPath $TokenPath -Raw)).Trim()
            if ($t -match '^[0-9a-f]{32,128}$') { return $t }
        }
    } catch { }
    $bytes = New-Object byte[] 32
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    $rng.GetBytes($bytes)
    $rng.Dispose()
    $t = -join ($bytes | ForEach-Object { $_.ToString('x2') })
    if (-not (Test-Path -LiteralPath $DataDir)) { New-Item -ItemType Directory -Path $DataDir -Force | Out-Null }
    Set-Content -LiteralPath $TokenPath -Value $t -Encoding ASCII
    return $t
}

function Get-WslExe {
    foreach ($p in @((Join-Path $env:SystemRoot 'Sysnative\wsl.exe'), (Join-Path $env:SystemRoot 'System32\wsl.exe'))) {
        if (Test-Path -LiteralPath $p) { return $p }
    }
    $cmd = Get-Command wsl.exe -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    throw '找不到 wsl.exe，請確認這台電腦已安裝 WSL。'
}

# 任意字串 -> bash 單引號字面值（支援開頭的 ~/）
function ConvertTo-BashLiteral {
    param([string]$Text)
    if ($Text.StartsWith('~/')) { return '"$HOME"/' + (ConvertTo-BashLiteral $Text.Substring(2)) }
    return "'" + $Text.Replace("'", "'\''") + "'"
}

# 讀檔並統一成 LF、UTF-8（無 BOM）。用逗號回傳，避免 PowerShell 把 byte[] 拆開。
function Get-LfBytes {
    param([string]$Path)
    $text = [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8)
    $text = $text.Replace("`r`n", "`n")
    $bytes = (New-Object System.Text.UTF8Encoding($false)).GetBytes($text)
    return , $bytes
}

function New-ConfigSh {
    param($Cfg, [string]$Token)
    $profileArgs = ''
    if ($Cfg.Profile) { $profileArgs = '-p ' + (ConvertTo-BashLiteral $Cfg.Profile) }
    $web = '0'
    if ($Cfg.WebUI) { $web = '1' }
    $lines = @(
        '# generated by AgentDeckDesktop.ps1',
        ('ADK_AD=' + (ConvertTo-BashLiteral $Cfg.AgentDeckCommand)),
        ('ADK_PROFILE_ARGS=(' + $profileArgs + ')'),
        ('ADK_INTERVAL=' + [int]$Cfg.PollSeconds),
        ('ADK_WEB=' + $web),
        ('ADK_PORT=' + [int]$Cfg.Port),
        ('ADK_UP_PORT=' + [int]$Cfg.AgentDeckPort),
        ("ADK_TOKEN='" + $Token + "'"),
        ("ADK_VERSION='" + $AppVersion + "'")
    )
    return (($lines -join "`n") + "`n")
}

# 把 wsl\ 資料夾的檔案打包成一段 bash（base64 here-doc），經由 stdin 傳進 WSL 後執行 $Entry。
# 全部 ASCII、不經過命令列，所以沒有引號與長度問題。開頭的空行讓可能出現的 BOM 自成一行（無害）。
function New-WslBundle {
    param($Cfg, [string]$Token, [string]$Entry, [string]$EntryArgs = '')
    $sb = New-Object System.Text.StringBuilder
    [void]$sb.Append("`n# Agent Deck Desktop bundle (sent by AgentDeckDesktop.ps1)`n")
    [void]$sb.Append('D="$HOME/.cache/agent-deck-desktop"' + "`n")
    [void]$sb.Append('umask 077' + "`n")
    [void]$sb.Append('mkdir -p "$D/static" "$D/run" || exit 1' + "`n")
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    $files = @()
    foreach ($f in $BundleFiles) {
        $src = Join-Path $WslSrcDir $f.Src
        if (-not (Test-Path -LiteralPath $src)) { throw "找不到程式檔：$src（請確認 wsl 資料夾完整）" }
        $files += , @($f.Rel, (Get-LfBytes $src))
    }
    $files += , @('config.sh', $utf8.GetBytes((New-ConfigSh $Cfg $Token)))
    foreach ($pair in $files) {
        $b64 = ([Convert]::ToBase64String([byte[]]$pair[1], [Base64FormattingOptions]::InsertLineBreaks)).Replace("`r`n", "`n")
        # Write to a temp name, then rename into place: a window that loads while we install (or a cut-off pipe) must never read a
        # half-written desktop.js, which would silently leave out the 待處理 tab and the other desktop extras.
        [void]$sb.Append('base64 -d > "$D/' + $pair[0] + '.part" <<' + "'__ADK_EOF__'`n" + $b64 + "`n__ADK_EOF__`n")
        [void]$sb.Append('mv -f "$D/' + $pair[0] + '.part" "$D/' + $pair[0] + '" || exit 1' + "`n")
    }
    # $EntryArgs 只會是程式內寫死的選項（例如 --remotes），不含使用者輸入
    [void]$sb.Append('exec bash --noprofile --norc "$D/' + $Entry + '" ' + $EntryArgs + "`n")
    return $sb.ToString()
}

# 啟動 wsl.exe（bash 從 stdin 讀腳本）。stdin 先不關，等 bundle 寫完再關。
function New-WslProcess {
    param($Cfg)
    $wslArgs = '-e bash --noprofile --norc -s'
    if ($Cfg.Distro) { $wslArgs = ('-d "{0}" ' -f $Cfg.Distro) + $wslArgs }
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName               = Get-WslExe
    $psi.Arguments              = $wslArgs
    $psi.UseShellExecute        = $false
    $psi.CreateNoWindow         = $true
    $psi.RedirectStandardInput  = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError  = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $psi.StandardErrorEncoding  = [System.Text.Encoding]::UTF8
    $psi.EnvironmentVariables['WSL_UTF8'] = '1'   # 讓 wsl.exe 自己的訊息也用 UTF-8
    return [System.Diagnostics.Process]::Start($psi)
}

# 同步執行一個 WSL 端腳本並取回輸出（安裝程式用；在主控台裡等待沒關係）
function Invoke-WslEntry {
    param($Cfg, [string]$Token, [string]$Entry, [int]$TimeoutSec = 120, [string]$EntryArgs = '')
    $p = New-WslProcess $Cfg
    $outTask = $p.StandardOutput.ReadToEndAsync()
    $errTask = $p.StandardError.ReadToEndAsync()
    $bytes = [System.Text.Encoding]::ASCII.GetBytes((New-WslBundle $Cfg $Token $Entry $EntryArgs))
    $stream = $p.StandardInput.BaseStream
    $stream.Write($bytes, 0, $bytes.Length)
    $stream.Flush()
    $stream.Close()
    if (-not $p.WaitForExit($TimeoutSec * 1000)) {
        try { $p.Kill() } catch { }
        throw "逾時（$TimeoutSec 秒）"
    }
    return ([string]$outTask.Result + "`n" + [string]$errTask.Result).Replace([string][char]0, '')
}

function Get-BrowserExe {
    param($Cfg)
    if ($Cfg.BrowserPath -and (Test-Path -LiteralPath $Cfg.BrowserPath)) { return $Cfg.BrowserPath }
    foreach ($base in @(${env:ProgramFiles(x86)}, $env:ProgramFiles, $env:LOCALAPPDATA)) {
        if (-not $base) { continue }
        $c = Join-Path $base 'Microsoft\Edge\Application\msedge.exe'
        if (Test-Path -LiteralPath $c) { return $c }
    }
    $keys = @(
        'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe',
        'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe',
        'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe',
        'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe'
    )
    foreach ($key in $keys) {
        try {
            $v = (Get-ItemProperty -LiteralPath $key -ErrorAction Stop).'(default)'
            if ($v -and (Test-Path -LiteralPath $v)) { return $v }
        } catch { }
    }
    return $null
}

# 找出用我們專用設定檔開的瀏覽器（Agent Deck 視窗）
# Win32 小工具：列舉視窗、把視窗叫到最前面
function Initialize-Win32 {
    if ('AgentDeckDesktop.Win32' -as [type]) { return $true }
    try {
        Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
namespace AgentDeckDesktop {
  public static class Win32 {
    delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hWnd, uint cmd);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hWnd, StringBuilder s, int n);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hWnd, StringBuilder s, int n);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int cmd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr hWnd, bool altTab);

    // Visible top-level Chromium windows (class Chrome_WidgetWin_1) with a title.
    // pids == null: any process, but only titles that look like the Agent Deck app window.
    public static IntPtr[] FindBrowserWindows(uint[] pids, string titleHint) {
      List<IntPtr> found = new List<IntPtr>();
      EnumWindows(delegate (IntPtr h, IntPtr l) {
        if (!IsWindowVisible(h) || GetWindow(h, 4) != IntPtr.Zero) return true;   // 4 = GW_OWNER
        uint pid;
        GetWindowThreadProcessId(h, out pid);
        if (pids != null && Array.IndexOf(pids, pid) < 0) return true;
        StringBuilder cls = new StringBuilder(256);
        GetClassName(h, cls, cls.Capacity);
        if (cls.ToString() != "Chrome_WidgetWin_1") return true;
        StringBuilder title = new StringBuilder(512);
        if (GetWindowText(h, title, title.Capacity) == 0) return true;
        if (pids == null) {
          string t = title.ToString();
          if (t.IndexOf(titleHint, StringComparison.OrdinalIgnoreCase) < 0 || t.IndexOf("Microsoft", StringComparison.OrdinalIgnoreCase) >= 0 || t.IndexOf("Google Chrome", StringComparison.OrdinalIgnoreCase) >= 0) return true;
        }
        found.Add(h);
        return true;
      }, IntPtr.Zero);
      return found.ToArray();
    }

    public static void Activate(IntPtr hWnd) {
      if (IsIconic(hWnd)) ShowWindowAsync(hWnd, 9);   // SW_RESTORE
      SetForegroundWindow(hWnd);
      if (GetForegroundWindow() != hWnd) SwitchToThisWindow(hWnd, true);
    }
  }
}
'@
        return $true
    } catch {
        try { Write-Log ('無法載入視窗工具：' + $_.Exception.Message) } catch { }
        return $false
    }
}

# 找出 Agent Deck 視窗（用我們專用瀏覽器設定檔開的 Edge App 視窗）。回傳視窗 handle，找不到回傳 Zero。
# 不能靠 Process.MainWindowHandle：Chromium 的瀏覽器程序有很多隱藏視窗，常常拿到 0，結果每次都開新視窗。
function Find-AppWindow {
    if (-not (Initialize-Win32)) { return [IntPtr]::Zero }
    $needle = $BrowserProfile.ToLowerInvariant()
    $pids = $null
    try {
        $pids = [uint32[]]@(Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" -ErrorAction Stop |
            Where-Object { $_.CommandLine -and $_.CommandLine.ToLowerInvariant().Contains($needle) } |
            ForEach-Object { [uint32]$_.ProcessId })
    } catch {
        $pids = $null   # 查不到程序命令列時，改用視窗標題判斷
    }
    if ($null -ne $pids -and $pids.Count -eq 0) { return [IntPtr]::Zero }
    try {
        $wins = [AgentDeckDesktop.Win32]::FindBrowserWindows($pids, 'Agent Deck')
        if ($wins.Count -gt 0) { return $wins[0] }
    } catch { }
    return [IntPtr]::Zero
}

function Set-WindowForeground {
    param([IntPtr]$Handle)
    if ($Handle -eq [IntPtr]::Zero) { return }
    try { [AgentDeckDesktop.Win32]::Activate($Handle) } catch { Write-Log ('無法切換到視窗：' + $_.Exception.Message) }
}

# 開一個新的 Agent Deck 視窗（Edge App 模式、專用設定檔）
function Start-AppWindow {
    param($Cfg, [string]$Token, [string]$Base, [string]$Path)
    $exe = Get-BrowserExe $Cfg
    if (-not $exe) { throw '找不到 Microsoft Edge。請在設定檔的 BrowserPath 填入 msedge.exe 或 chrome.exe 的完整路徑。' }
    if (-not (Test-Path -LiteralPath $BrowserProfile)) { New-Item -ItemType Directory -Path $BrowserProfile -Force | Out-Null }
    $url = $Base + $Path + '?token=' + $Token
    $argLine = '--user-data-dir="{0}" --app="{1}" --window-size={2},{3} --no-first-run --no-default-browser-check' -f `
        $BrowserProfile, $url, $Cfg.WindowWidth, $Cfg.WindowHeight
    Start-Process -FilePath $exe -ArgumentList $argLine
}

function Get-PsArguments {
    param([switch]$Bg)
    $a = '-NoProfile -ExecutionPolicy Bypass -STA -WindowStyle Hidden -File "{0}"' -f $ScriptPath
    if ($Bg) { $a += ' -Background' }
    return $a
}

function Start-DesktopDetached {
    param([switch]$Bg)
    Start-Process -FilePath $PowerShellExe -ArgumentList (Get-PsArguments -Bg:$Bg) -WindowStyle Hidden -WorkingDirectory $ScriptDir
}

function New-AppShortcut {
    param([string]$Path, [switch]$Bg)
    $wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'
    $dir = Split-Path -Parent $Path
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $shell = New-Object -ComObject WScript.Shell
    $lnk = $shell.CreateShortcut($Path)
    if ((Test-Path -LiteralPath $wscript) -and (Test-Path -LiteralPath $VbsLauncher)) {
        # 透過 VBS 啟動，完全不會出現主控台視窗
        $lnk.TargetPath = $wscript
        $lnk.Arguments  = '"{0}"' -f $VbsLauncher
        if ($Bg) { $lnk.Arguments += ' -Background' }
    } else {
        $lnk.TargetPath = $PowerShellExe
        $lnk.Arguments  = Get-PsArguments -Bg:$Bg
    }
    $lnk.WorkingDirectory = $ScriptDir
    $lnk.WindowStyle      = 7
    $lnk.Description      = 'Agent Deck Desktop：WSL agent-deck 的桌面視窗與通知'
    $edge = Get-BrowserExe @{ BrowserPath = '' }
    if ($edge) { $lnk.IconLocation = $edge + ',0' }
    $lnk.Save()
}

function Stop-OtherInstances {
    param([string[]]$ScriptNames)
    $count = 0
    try {
        $procs = @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe' OR Name='pwsh.exe'" -ErrorAction Stop |
            Where-Object {
                $cl = $_.CommandLine
                $_.ProcessId -ne $PID -and $cl -and ($cl -notmatch '-(Install|Uninstall)\b') -and
                (@($ScriptNames | Where-Object { $cl -like ('*' + $_ + '*') }).Count -gt 0)
            })
        foreach ($p in $procs) {
            try { Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop; $count++ } catch { }
        }
    } catch { }
    return $count
}

function Read-RuntimeState {
    try {
        if (Test-Path -LiteralPath $StatePath) {
            return (Get-Content -LiteralPath $StatePath -Raw -Encoding UTF8 | ConvertFrom-Json)
        }
    } catch { }
    return $null
}

# =============================================================================
#  安裝 / 移除
# =============================================================================
if ($Install) {
    Write-Host ''
    Write-Host "== $AppTitle v$AppVersion 安裝 ==" -ForegroundColor Cyan
    try { Get-ChildItem -LiteralPath $ScriptDir -File -Recurse | Unblock-File -ErrorAction SilentlyContinue } catch { }

    $cfg = Read-Config
    $token = Get-WebToken
    Write-Host "設定檔：$ConfigPath"

    $browser = Get-BrowserExe $cfg
    if ($browser) { Write-Host "  瀏覽器：$browser" -ForegroundColor Green }
    else { Write-Host '  找不到 Microsoft Edge，視窗功能無法使用（通知仍可用）。可在設定檔 BrowserPath 指定。' -ForegroundColor Yellow }

    Write-Host '檢查 WSL 環境（第一次啟動 WSL 可能要等十幾秒）…'
    $facts = @{}
    try {
        $text = Invoke-WslEntry $cfg $token 'probe.sh' 180
        foreach ($l in ($text -split "`r?`n")) {
            $l = $l.Trim()
            if ($l -match '^(FOUND|MISSING|VERSION|LIST|WEB|TMUX|PYTHON|RECALL|REMOTES)\b ?(.*)$') { $facts[$Matches[1]] = $Matches[2] }
        }
        if ($facts.ContainsKey('FOUND')) {
            Write-Host ('  agent-deck：' + $facts['FOUND'] + '  ' + $facts['VERSION']) -ForegroundColor Green
            if ($facts['LIST'] -eq 'OK') { Write-Host '  agent-deck list --json：正常' -ForegroundColor Green }
            else { Write-Host ('  agent-deck list --json 失敗：' + $facts['LIST']) -ForegroundColor Yellow }
            if ($facts['WEB'] -eq 'OK') { Write-Host '  Web 介面：支援' -ForegroundColor Green }
            else { Write-Host '  Web 介面：這個 agent-deck 版本太舊，請在 WSL 執行 agent-deck update（通知功能仍可用）' -ForegroundColor Yellow }
        } else {
            Write-Host '  WSL 內找不到 agent-deck。' -ForegroundColor Yellow
            Write-Host "  請編輯 $ConfigPath ，把 AgentDeckCommand 設成完整路徑（在 WSL 執行 which agent-deck 查詢）；"
            Write-Host '  若不是預設的 WSL 發行版，也請填 Distro。'
            $tail = @($text -split "`r?`n" | Where-Object { $_.Trim() } | Select-Object -Last 3)
            if ($tail.Count -gt 0) { Write-Host ('  WSL 輸出：' + ($tail -join ' | ')) -ForegroundColor DarkGray }
        }
        if ($facts['TMUX'] -like 'MISSING*') { Write-Host '  找不到 tmux（agent-deck 需要）' -ForegroundColor Yellow }
        if ($facts['PYTHON'] -like 'OK*') { Write-Host ('  python3：' + $facts['PYTHON'].Substring(2).Trim() + '（並排檢視可用）') -ForegroundColor Green }
        else { Write-Host '  WSL 沒有 python3：並排檢視等增強功能無法使用。可在 WSL 執行 sudo apt install python3' -ForegroundColor Yellow }

        if ($facts['RECALL'] -like 'OFF*' -and $facts.ContainsKey('FOUND')) {
            Write-Host ''
            Write-Host 'Chat 檢視（用 Markdown 顯示對話、表格）需要開啟 agent-deck 的 recall 設定：' -ForegroundColor Cyan
            Write-Host ('  會在 ' + $facts['RECALL'].Substring(3).Trim() + ' 加入 [recall] enabled = true（原檔會先備份）')
            $ans = Read-Host '  現在幫你開啟嗎？(Y/n)'
            if (-not $ans -or $ans -match '^[Yy]') {
                $r = Invoke-WslEntry $cfg $token 'recall.sh' 60
                if ($r -match 'LOCAL (DONE|ALREADY) (.+)') { Write-Host ('  已開啟：' + $Matches[2].Trim()) -ForegroundColor Green }
                else { Write-Host ('  開啟失敗：' + (($r -split "`r?`n" | Where-Object { $_.Trim() }) -join ' | ')) -ForegroundColor Yellow }
            } else {
                Write-Host '  略過。之後可在系統匣圖示右鍵 →「啟用 Chat 檢視」。'
            }
        } elseif ($facts['RECALL'] -like 'ON*') {
            Write-Host '  Chat 檢視（recall）：已開啟' -ForegroundColor Green
        }
        $remoteCount = 0
        if ($facts['REMOTES']) { [void][int]::TryParse(($facts['REMOTES'] -split ' ')[0], [ref]$remoteCount) }
        if ($remoteCount -gt 0 -and $facts.ContainsKey('FOUND')) {
            Write-Host ''
            Write-Host ("你有 {0} 台遠端 server。遠端 session 的 Chat 需要那台 server 也開啟 recall。" -f $remoteCount) -ForegroundColor Cyan
            $ans2 = Read-Host '  要透過 SSH 一併在遠端 server 開啟嗎？(y/N)'
            if ($ans2 -match '^[Yy]') {
                Write-Host '  連線中（每台最多約 40 秒）…'
                $r2 = Invoke-WslEntry $cfg $token 'recall.sh' 600 '--remotes'
                foreach ($l in ($r2 -split "`r?`n")) {
                    if ($l -match '^REMOTE (\S+) (DONE|ALREADY)') { Write-Host ('  ' + $Matches[1] + '：已開啟') -ForegroundColor Green }
                    elseif ($l -match '^REMOTE (\S+) (.*)$') { Write-Host ('  ' + $Matches[1] + '：' + $Matches[2]) -ForegroundColor Yellow }
                    elseif ($l -match '^REMOTES FAIL (.*)$') { Write-Host ('  無法取得遠端清單：' + $Matches[1]) -ForegroundColor Yellow }
                }
            } else {
                Write-Host '  略過。之後可在系統匣圖示右鍵 →「啟用 Chat 檢視」選【是】。'
            }
        }
    } catch {
        Write-Host ('  無法檢查 WSL：' + $_.Exception.Message) -ForegroundColor Yellow
    }

    $stopped = Stop-OtherInstances @('AgentDeckDesktop.ps1', 'AgentDeckNotifier.ps1')
    if ($stopped -gt 0) { Write-Host "已結束舊的執行個體（$stopped 個）。" }
    foreach ($old in @((Join-Path $StartupDir $OldShortcutFile), (Join-Path $ProgramsDir $OldShortcutFile))) {
        if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Force; Write-Host "已移除舊版通知器捷徑：$old" }
    }

    try {
        New-AppShortcut $StartMenuLnk
        Write-Host '已建立開始功能表捷徑：Agent Deck'
        New-AppShortcut $StartupLnk -Bg
        Write-Host '已設定登入 Windows 時自動常駐（只在系統匣，不開視窗）。'
    } catch {
        Write-Host ('建立捷徑失敗：' + $_.Exception.Message) -ForegroundColor Yellow
    }

    Start-DesktopDetached
    Write-Host ''
    Write-Host '完成！Agent Deck 視窗會在 Web 介面就緒後自動開啟（約數秒）。' -ForegroundColor Green
    Write-Host '之後從開始功能表的「Agent Deck」開啟；系統匣圖示右鍵有更多選項。'
    exit 0
}

if ($Uninstall) {
    Write-Host ''
    Write-Host "== $AppTitle v$AppVersion 移除 ==" -ForegroundColor Cyan
    $stopped = Stop-OtherInstances @('AgentDeckDesktop.ps1', 'AgentDeckNotifier.ps1')
    Write-Host "已結束執行中的程式：$stopped 個（WSL 端的 agent-deck web 會在幾秒內自動停止）"
    foreach ($l in @($StartupLnk, $StartMenuLnk, (Join-Path $StartupDir $OldShortcutFile), (Join-Path $ProgramsDir $OldShortcutFile))) {
        if (Test-Path -LiteralPath $l) { Remove-Item -LiteralPath $l -Force; Write-Host "已刪除捷徑：$l" }
    }
    Write-Host "設定、記錄檔與視窗的瀏覽器資料保留在：$DataDir（不需要可自行刪除）"
    exit 0
}

# =============================================================================
#  系統匣常駐模式
# =============================================================================
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$Config = Read-Config
$Token  = Get-WebToken

# ---- 單一實例：已在執行時，第二次啟動 = 叫出視窗 ----
$Mutex = New-Object System.Threading.Mutex($false, $MutexName)
$HasMutex = $false
try { $HasMutex = $Mutex.WaitOne(3000) } catch { $HasMutex = $true }   # AbandonedMutexException = 上次異常結束，視同取得
if (-not $HasMutex) {
    if (-not $Background) {
        try {
            $rt = Read-RuntimeState
            $win = Find-AppWindow
            if ($win -ne [IntPtr]::Zero) { Set-WindowForeground $win }
            elseif ($rt -and $rt.ready) { Start-AppWindow $Config $Token ([string]$rt.base) '/' }
            else {
                [System.Windows.Forms.MessageBox]::Show("$AppTitle 正在啟動 Web 介面，請稍候幾秒再開一次。`n（狀態請看工作列右下角的系統匣圖示）", $AppTitle) | Out-Null
            }
        } catch {
            [System.Windows.Forms.MessageBox]::Show("無法開啟視窗：$($_.Exception.Message)", $AppTitle) | Out-Null
        }
    }
    exit 0
}

Write-Log ("啟動 {0} v$AppVersion（PowerShell {1}）Background={2} 設定：Distro='{3}' Command='{4}' Profile='{5}' WebUI={6} Port={7}" -f `
    $AppTitle, $PSVersionTable.PSVersion, [bool]$Background, $Config.Distro, $Config.AgentDeckCommand, $Config.Profile, $Config.WebUI, $Config.Port)

$oldStopped = Stop-OtherInstances @('AgentDeckNotifier.ps1')
if ($oldStopped -gt 0) { Write-Log "已結束舊版通知器（$oldStopped 個），避免重複通知" }

$State = @{
    Proc          = $null
    OutTask       = $null
    ErrTask       = $null
    Stdin         = $null
    StdinClosed   = $true
    RestartAt     = [DateTime]::MinValue
    Backoff       = 0
    LastLineAt    = Get-Date
    Connected     = $false
    Initialized   = $false
    LastError     = ''
    LastStderr    = ''
    LastParseErr  = ''
    Prev          = @{}       # id -> 上一次的狀態
    LastNotified  = @{}       # id -> 上次通知時間
    Waiting       = @()       # 目前 waiting 的 session 物件
    Total         = 0
    Paused        = $false
    Restart       = $false
    WebReady      = $false
    WebPort       = $Config.Port
    WebMode       = ''
    WebError      = ''
    WebFailShown  = $false
    ProxyNote     = ''
    PendingOpen   = $null     # $null = 沒有；'' = 開首頁；其他 = 要開的 session id
    LastLaunch    = $null     # 上次開新視窗的時間（避免連點開出好幾個）
    WslVersion    = ''        # WSL 端回報的版本（應該等於 $AppVersion）
    LastBalloonIds = @()
    Jobs          = (New-Object System.Collections.ArrayList)
}
if (-not $Background -and $Config.OpenWindowOnStart -and $Config.WebUI) { $State.PendingOpen = '' }
$IconCache = @{}

function Save-RuntimeState {
    try {
        $o = [ordered]@{
            pid   = $PID
            ready = [bool]$State.WebReady
            base  = ('http://127.0.0.1:' + $State.WebPort)
            mode  = [string]$State.WebMode
            error = [string]$State.WebError
        }
        ($o | ConvertTo-Json) | Set-Content -LiteralPath $StatePath -Encoding UTF8
    } catch { }
}

function Get-Prop {
    param($Obj, [string]$Name)
    if ($null -eq $Obj) { return $null }
    $p = $Obj.PSObject.Properties[$Name]
    if ($p) { return $p.Value }
    return $null
}

function Limit-Text {
    param([string]$Text, [int]$Max)
    if ($null -eq $Text) { return '' }
    if ($Text.Length -le $Max) { return $Text }
    return $Text.Substring(0, [Math]::Max(0, $Max - 1)) + '…'
}

# 從 agent-deck 的 JSON（陣列，或包在 sessions 欄位裡）挑出 session 物件
function Get-SessionRows {
    param($Node)
    if ($null -eq $Node) { return }
    if ($Node -is [System.Array]) {
        foreach ($n in $Node) { Get-SessionRows $n }
        return
    }
    if ($Node -is [string] -or $Node -is [ValueType]) { return }
    $props = $Node.PSObject.Properties
    if ($props['status'] -and ($props['id'] -or $props['title'])) { $Node; return }
    if ($props['sessions']) { Get-SessionRows $Node.sessions }
}

function Get-SessionName {
    param($Row)
    $t = [string](Get-Prop $Row 'title')
    if ($t) { return $t }
    return [string](Get-Prop $Row 'id')
}

function Get-WaitingMinutesText {
    param($Row)
    $ws = Get-Prop $Row 'waiting_since'
    if (-not $ws) { return '' }
    try {
        if ($ws -is [DateTime]) { $since = $ws.ToUniversalTime() }
        else { $since = ([DateTimeOffset]::Parse([string]$ws, [Globalization.CultureInfo]::InvariantCulture)).UtcDateTime }
        $sec = ([DateTime]::UtcNow - $since).TotalSeconds
        if ($sec -lt 60)   { return '剛剛' }
        if ($sec -lt 3600) { return ('{0} 分鐘' -f [int][Math]::Floor($sec / 60)) }
        return ('{0} 小時 {1} 分' -f [int][Math]::Floor($sec / 3600), [int][Math]::Floor(($sec % 3600) / 60))
    } catch { return '' }
}

# ---- 系統匣圖示（動態繪製：灰=沒事、橘+數字=有人等你、紅!=連不上） ----
function Get-TrayIcon {
    param([string]$Key, [int[]]$Rgb, [string]$Text)
    if ($IconCache.ContainsKey($Key)) { return $IconCache[$Key] }
    $bmp = New-Object System.Drawing.Bitmap -ArgumentList 32, 32
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode     = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
    $g.Clear([System.Drawing.Color]::Transparent)
    $brush = New-Object System.Drawing.SolidBrush -ArgumentList ([System.Drawing.Color]::FromArgb(255, $Rgb[0], $Rgb[1], $Rgb[2]))
    $g.FillEllipse($brush, 1, 1, 30, 30)
    if ($Text) {
        $size = 18
        if ($Text.Length -ge 2) { $size = 14 }
        $font = New-Object System.Drawing.Font -ArgumentList 'Segoe UI', ([single]$size), ([System.Drawing.FontStyle]::Bold), ([System.Drawing.GraphicsUnit]::Pixel)
        $sf = New-Object System.Drawing.StringFormat
        $sf.Alignment     = [System.Drawing.StringAlignment]::Center
        $sf.LineAlignment = [System.Drawing.StringAlignment]::Center
        $rect = New-Object System.Drawing.RectangleF -ArgumentList ([single]0), ([single]1), ([single]32), ([single]32)
        $g.DrawString($Text, $font, [System.Drawing.Brushes]::White, $rect, $sf)
        $font.Dispose(); $sf.Dispose()
    }
    $brush.Dispose(); $g.Dispose()
    $icon = [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
    $bmp.Dispose()
    $IconCache[$Key] = $icon
    return $icon
}

function Update-Tray {
    $n = @($State.Waiting).Count
    if (-not $State.Connected) {
        if ($State.LastError) {
            $NotifyIcon.Icon = Get-TrayIcon 'err' @(211, 47, 47) '!'
            $NotifyIcon.Text = Limit-Text ('Agent Deck：' + $State.LastError) 63
        } else {
            $NotifyIcon.Icon = Get-TrayIcon 'conn' @(120, 144, 156) '…'
            $NotifyIcon.Text = 'Agent Deck：連線 WSL 中…'
        }
        return
    }
    $label = [string]$n
    if ($n -gt 9) { $label = '9+' }
    if ($State.Paused) {
        $NotifyIcon.Icon = Get-TrayIcon ("p$label") @(158, 158, 158) $(if ($n -gt 0) { $label } else { 'II' })
        $NotifyIcon.Text = Limit-Text ("Agent Deck：通知已暫停（$n 個等待回覆）") 63
    } elseif ($n -gt 0) {
        $NotifyIcon.Icon = Get-TrayIcon ("w$label") @(245, 124, 0) $label
        $NotifyIcon.Text = Limit-Text ("Agent Deck：$n 個 session 等待你回覆") 63
    } else {
        $NotifyIcon.Icon = Get-TrayIcon 'ok' @(84, 110, 122) 'A'
        $NotifyIcon.Text = Limit-Text ("Agent Deck：$($State.Total) 個 session，沒有等待中的") 63
    }
}

function Show-Balloon {
    param([string]$Title, [string]$Text, [string[]]$SessionIds = @())
    if (-not $Text) { $Text = ' ' }
    $State.LastBalloonIds = @($SessionIds)
    try {
        $NotifyIcon.ShowBalloonTip(10000, (Limit-Text $Title 63), (Limit-Text $Text 255), [System.Windows.Forms.ToolTipIcon]::Info)
    } catch { Write-Log "顯示通知失敗：$($_.Exception.Message)" }
}

function Show-WaitingNotification {
    param([object[]]$Rows)
    $ids = @($Rows | ForEach-Object { [string](Get-Prop $_ 'id') } | Where-Object { $_ })
    $hint = ''
    if ($Config.WebUI) { $hint = "`n（點這則通知直接開啟）" }
    if ($Rows.Count -eq 1) {
        $r = $Rows[0]
        $meta = @()
        $tool = [string](Get-Prop $r 'tool');  if ($tool) { $meta += $tool }
        $grp  = [string](Get-Prop $r 'group'); if ($grp)  { $meta += $grp }
        $body = ($meta -join ' · ')
        $path = [string](Get-Prop $r 'path')
        if ($path) { $body = ($body + "`n" + $path).Trim() }
        Show-Balloon ('✅ ' + (Get-SessionName $r) + ' 等待你回覆') ($body + $hint) $ids
    } else {
        $names = $Rows | ForEach-Object { '• ' + (Get-SessionName $_) }
        Show-Balloon ('✅ {0} 個 session 等待你回覆' -f $Rows.Count) (($names -join "`n") + $hint) $ids
    }
}

function Set-Disconnected {
    param([string]$Message)
    $State.Connected = $false
    if ($Message -and $Message -ne $State.LastError) { Write-Log $Message }
    $State.LastError = $Message
    Update-Tray
}

# ---- 開啟 / 叫出 Agent Deck 視窗 ----
function Send-OpenCommand {
    param([string]$Base, [string]$SessionId)
    return (Send-AdkCommand $Base '/__adk/open' (@{ id = $SessionId } | ConvertTo-Json -Compress))
}

function Send-AdkCommand {
    param([string]$Base, [string]$Path, [string]$JsonBody = '{}')
    try {
        $req = [System.Net.WebRequest]::Create($Base + $Path)
        $req.Method = 'POST'
        $req.Proxy = $null
        $req.Timeout = 3000
        $req.ContentType = 'application/json'
        $req.Headers.Add('X-ADK-Token', $Token)
        $body = [System.Text.Encoding]::UTF8.GetBytes($JsonBody)
        $req.ContentLength = $body.Length
        $s = $req.GetRequestStream()
        $s.Write($body, 0, $body.Length)
        $s.Close()
        $resp = $req.GetResponse()
        $reader = New-Object System.IO.StreamReader -ArgumentList $resp.GetResponseStream(), ([System.Text.Encoding]::UTF8)
        $json = ConvertFrom-Json -InputObject ($reader.ReadToEnd())
        $reader.Close(); $resp.Close()
        return [int]$json.clients
    } catch {
        Write-Log ('送出指令 ' + $Path + ' 失敗：' + $_.Exception.Message)
        return 0
    }
}

function Open-AppWindow {
    param([string]$SessionId = '')
    if (-not $Config.WebUI) {
        Show-Balloon $AppTitle 'Web 介面已在設定中關閉（WebUI = false），目前只提供通知。'
        return
    }
    if (-not $State.WebReady) {
        $State.PendingOpen = $SessionId
        if ($State.WebError) { Show-Balloon $AppTitle ('Web 介面無法使用：' + $State.WebError) }
        else { Show-Balloon $AppTitle 'Web 介面啟動中，好了會自動開啟視窗…' }
        return
    }
    $base = 'http://127.0.0.1:' + $State.WebPort
    $path = '/'
    if ($SessionId) { $path = '/s/' + [uri]::EscapeDataString($SessionId) }
    try {
        $win = Find-AppWindow
        if ($win -ne [IntPtr]::Zero) {
            # 已經有視窗：請它切換 session，然後叫到最前面。絕不再開第二個視窗。
            if ($SessionId -and $State.WebMode -eq 'proxy') {
                if ((Send-OpenCommand $base $SessionId) -le 0) {
                    Write-Log '視窗目前沒有接收切換指令；它被叫到前面後會補收（若沒有切換，在視窗按 F5）'
                }
            }
            Set-WindowForeground $win
            return
        }
        # 剛按過、視窗還在開：不要再開一個
        if ($State.LastLaunch -and ((Get-Date) - $State.LastLaunch).TotalSeconds -lt 15) {
            Write-Log '視窗正在開啟中，略過重複開啟'
            return
        }
        $State.LastLaunch = Get-Date
        Start-AppWindow $Config $Token $base $path
    } catch {
        Write-Log ('開啟視窗失敗：' + $_.Exception.Message)
        Show-Balloon $AppTitle ('開啟視窗失敗：' + $_.Exception.Message)
    }
}

function Format-WebError {
    param([string]$Detail)
    $code = ($Detail -split ' ', 2)[0]
    $rest = ''
    if ($Detail.Contains(' ')) { $rest = ($Detail -split ' ', 2)[1] }
    switch ($code) {
        'PORT_IN_USE' { return "連接埠 $rest 已被占用（可在設定檔改 AgentDeckPort）" }
        'TIMEOUT'     { return 'agent-deck web 啟動逾時' }
        'EXITED' {
            if ($rest -match 'flag provided but not defined|unknown flag|unknown command') { return 'agent-deck 版本太舊，請在 WSL 執行 agent-deck update' }
            return ('agent-deck web 啟動失敗：' + (Limit-Text $rest 120))
        }
        default { return (Limit-Text $Detail 140) }
    }
}

# ---- WSL 端程序 ----
function Send-BundleAsync {
    param($Holder, [string]$Entry, [string]$EntryArgs = '')
    $bytes = [System.Text.Encoding]::ASCII.GetBytes((New-WslBundle $Config $Token $Entry $EntryArgs))
    $Holder.StdinClosed = $false
    $Holder.Stdin = $Holder.Proc.StandardInput.BaseStream.WriteAsync($bytes, 0, $bytes.Length)   # 不卡住 UI
}

function Close-StdinWhenSent {
    param($Holder)
    if ($Holder.StdinClosed -or $null -eq $Holder.Stdin -or $null -eq $Holder.Proc) { return }
    if (-not $Holder.Stdin.IsCompleted) { return }
    $Holder.StdinClosed = $true
    if ($Holder.Stdin.IsFaulted) {
        $msg = '?'
        try { $msg = $Holder.Stdin.Exception.InnerException.Message } catch { }
        Write-Log ('傳送程式檔到 WSL 失敗：' + $msg)
    }
    try { $Holder.Proc.StandardInput.BaseStream.Close() } catch { }
}

function Start-Watcher {
    $State.LastLineAt = Get-Date
    $p = New-WslProcess $Config
    $State.Proc    = $p
    $State.OutTask = $p.StandardOutput.ReadLineAsync()
    $State.ErrTask = $p.StandardError.ReadLineAsync()
    Send-BundleAsync $State 'desktop.sh'
    Write-Log "已啟動 WSL 端程序（PID $($p.Id)）"
}

function Stop-Watcher {
    $p = $State.Proc
    $State.Proc = $null; $State.OutTask = $null; $State.ErrTask = $null; $State.Stdin = $null; $State.StdinClosed = $true
    if ($State.WebReady) { $State.WebReady = $false; Save-RuntimeState }
    if ($p) {
        try { if (-not $p.HasExited) { $p.Kill() } } catch { }
        try { $p.Dispose() } catch { }
    }
}

function Request-Restart {
    if ($State.Backoff -le 0) { $State.Backoff = 3 } else { $State.Backoff = [Math]::Min(60, $State.Backoff * 2) }
    $State.RestartAt = (Get-Date).AddSeconds($State.Backoff)
}

function ConvertTo-CleanLine {
    param([string]$Line)
    return $Line.Replace([string][char]0, '').TrimEnd([char[]]@("`r"))
}

function Invoke-Snapshot {
    param([string]$Text)
    $i = $Text.IndexOfAny([char[]]@('[', '{'))
    if ($i -lt 0) { throw 'agent-deck list --json 沒有輸出 JSON' }
    $parsed = ConvertFrom-Json -InputObject $Text.Substring($i)
    $rows = @(Get-SessionRows $parsed)
    $State.LastParseErr = ''

    $now = Get-Date
    $current = @{}
    $waiting = New-Object System.Collections.ArrayList
    $fresh   = New-Object System.Collections.ArrayList
    foreach ($r in $rows) {
        if (Get-Prop $r 'archived') { continue }
        $id = [string](Get-Prop $r 'id')
        if (-not $id) { $id = [string](Get-Prop $r 'title') }
        if (-not $id) { continue }
        $status = ([string](Get-Prop $r 'status')).ToLowerInvariant()
        $current[$id] = $status
        if ($status -ne 'waiting') { continue }
        [void]$waiting.Add($r)
        if (-not $State.Initialized) { continue }
        if (-not $State.Prev.ContainsKey($id)) { continue }          # 新出現的 session 不算「完成」
        $prev = $State.Prev[$id]
        if ($prev -eq 'waiting') { continue }
        if ($Config.IgnoreFrom -contains $prev) { continue }
        $last = $State.LastNotified[$id]
        if ($last -and (($now - $last).TotalSeconds -lt $Config.CooldownSeconds)) { continue }
        $State.LastNotified[$id] = $now
        [void]$fresh.Add($r)
        Write-Log ('{0}：{1} → waiting' -f (Get-SessionName $r), $prev)
    }

    $wasConnected = $State.Connected
    $State.Prev      = $current
    $State.Waiting   = @($waiting)
    $State.Total     = $current.Count
    $State.Connected = $true
    $State.LastError = ''
    $State.Backoff   = 0
    if (-not $wasConnected) { Write-Log "已連上 agent-deck：$($current.Count) 個 session，$($waiting.Count) 個 waiting" }

    if (-not $State.Initialized) {
        $State.Initialized = $true
        if ($waiting.Count -gt 0 -and -not $State.Paused) {
            $names = $waiting | ForEach-Object { '• ' + (Get-SessionName $_) }
            $ids = @($waiting | ForEach-Object { [string](Get-Prop $_ 'id') } | Where-Object { $_ })
            Show-Balloon ('目前有 {0} 個 session 等待你回覆' -f $waiting.Count) ($names -join "`n") $ids
        }
    } elseif ($fresh.Count -gt 0 -and -not $State.Paused) {
        Show-WaitingNotification @($fresh)
    }
    Update-Tray
}

function Invoke-WatcherLine {
    param([string]$Line)
    if ([string]::IsNullOrEmpty($Line)) { return }
    $State.LastLineAt = Get-Date
    if ($Line.StartsWith('OK ') -or $Line -eq 'OK') {
        try { Invoke-Snapshot $Line.Substring([Math]::Min(3, $Line.Length)) }
        catch {
            $msg = $_.Exception.Message
            if ($msg -ne $State.LastParseErr) {
                $State.LastParseErr = $msg
                Write-Log ('解析 agent-deck 輸出失敗：{0}｜{1}' -f $msg, (Limit-Text $Line 300))
            }
        }
        return
    }
    if ($Line.StartsWith('WEB READY ')) {
        $parts = $Line.Split(' ')
        $State.WebPort  = [int]$parts[2]
        $State.WebMode  = 'direct'
        if ($parts.Count -gt 3) { $State.WebMode = $parts[3] }
        $State.WebReady = $true
        $State.WebError = ''
        Save-RuntimeState
        Write-Log ("Web 介面就緒：http://127.0.0.1:{0}（{1}）" -f $State.WebPort, $State.WebMode)
        if ($null -ne $State.PendingOpen) {
            $sid = $State.PendingOpen
            $State.PendingOpen = $null
            Open-AppWindow $sid
        }
        return
    }
    if ($Line.StartsWith('WEB FAIL ')) {
        $State.WebReady = $false
        $err = Format-WebError $Line.Substring(9)
        if ($err -ne $State.WebError) { Write-Log ('Web 介面無法啟動：' + $Line.Substring(9)) }
        $State.WebError = $err
        Save-RuntimeState
        if (-not $State.WebFailShown -or $null -ne $State.PendingOpen) {
            $State.WebFailShown = $true
            $State.PendingOpen = $null
            Show-Balloon 'Agent Deck 視窗無法開啟' ($err + "`n（waiting 通知仍正常運作）")
        }
        return
    }
    if ($Line.StartsWith('WEB DOWN')) {
        $State.WebReady = $false
        $State.WebError = 'agent-deck web 停止了，30 秒內自動重啟'
        Save-RuntimeState
        Write-Log ('agent-deck web 停止：' + $Line.Substring(8).Trim())
        return
    }
    if ($Line.StartsWith('LOG ')) {
        $msg = $Line.Substring(4)
        if ($msg -ne $State.LastStderr) { Write-Log ('[wsl] ' + $msg); $State.LastStderr = $msg }
        if ($msg -like 'PROXY_FAIL NO_PYTHON*') { $State.ProxyNote = 'WSL 沒有 python3，並排檢視無法使用（sudo apt install python3）' }
        elseif ($msg -like 'PROXY_FAIL*') { $State.ProxyNote = '代理沒有啟動，並排檢視無法使用（詳見記錄檔）' }
        return
    }
    if ($Line.StartsWith('HELLO ')) { Write-Log ('WSL 端 agent-deck：' + $Line.Substring(6)); return }
    if ($Line.StartsWith('VERSION ')) {
        $State.WslVersion = $Line.Substring(8).Trim()
        if ($State.WslVersion -ne $AppVersion) { Write-Log ("警告：WSL 端版本 {0} 與 Windows 端 {1} 不同" -f $State.WslVersion, $AppVersion) }
        return
    }
    if ($Line.StartsWith('ERR NOTFOUND')) {
        Set-Disconnected ("WSL 內找不到 agent-deck（{0}），請在設定檔指定完整路徑" -f $Config.AgentDeckCommand)
        return
    }
    if ($Line.StartsWith('ERR ')) { Set-Disconnected ('agent-deck 錯誤：' + $Line.Substring(4)); return }
    if ($Line -ne $State.LastStderr) { Write-Log "[wsl] $Line"; $State.LastStderr = $Line }
}

function Invoke-Jobs {
    foreach ($job in @($State.Jobs)) {
        Close-StdinWhenSent $job
        $done = $false
        $text = ''
        if ($job.Proc.HasExited -and $job.Out.IsCompleted -and $job.Err.IsCompleted) {
            $done = $true
            try { $text = ([string]$job.Out.Result + "`n" + [string]$job.Err.Result).Replace([string][char]0, '') } catch { }
        } elseif (((Get-Date) - $job.Started).TotalSeconds -gt $job.Timeout) {
            $done = $true
            $text = 'TIMEOUT'
            try { $job.Proc.Kill() } catch { }
        }
        if ($done) {
            [void]$State.Jobs.Remove($job)
            try { $job.Proc.Dispose() } catch { }
            try { & $job.OnDone $text } catch { Write-Log ('背景工作處理失敗：' + $_.Exception.Message) }
        }
    }
}

function Start-WslJob {
    param([string]$Entry, [scriptblock]$OnDone, [string]$EntryArgs = '', [int]$TimeoutSec = 90)
    $p = New-WslProcess $Config
    $job = @{
        Proc = $p; Out = $p.StandardOutput.ReadToEndAsync(); Err = $p.StandardError.ReadToEndAsync()
        Stdin = $null; StdinClosed = $true; OnDone = $OnDone; Started = Get-Date; Timeout = $TimeoutSec
    }
    Send-BundleAsync $job $Entry $EntryArgs
    [void]$State.Jobs.Add($job)
}

function Invoke-Tick {
    if ($State.Jobs.Count -gt 0) { Invoke-Jobs }
    $now = Get-Date
    if ($null -eq $State.Proc) {
        if ($now -ge $State.RestartAt) {
            try { Start-Watcher }
            catch { Set-Disconnected ('無法啟動 wsl.exe：' + $_.Exception.Message); Request-Restart }
        }
        return
    }
    Close-StdinWhenSent $State

    # stderr：只記錄（同樣內容不重複寫）
    $n = 0
    while ($State.ErrTask -and $State.ErrTask.IsCompleted -and $n -lt 50) {
        $n++
        if ($State.ErrTask.IsFaulted -or $State.ErrTask.IsCanceled) { $State.ErrTask = $null; break }
        $raw = $State.ErrTask.Result
        if ($null -eq $raw) { $State.ErrTask = $null; break }     # EOF（注意：不能先丟進 [string] 參數，$null 會變成 ''）
        $line = ConvertTo-CleanLine $raw
        $State.ErrTask = $State.Proc.StandardError.ReadLineAsync()
        if ($line.Trim() -and $line -ne $State.LastStderr) { Write-Log "[wsl stderr] $line"; $State.LastStderr = $line }
    }

    # stdout：狀態快照與 Web 狀態
    $eof = $false
    $n = 0
    while ($State.OutTask -and $State.OutTask.IsCompleted -and $n -lt 50) {
        $n++
        if ($State.OutTask.IsFaulted -or $State.OutTask.IsCanceled) { $eof = $true; break }
        $raw = $State.OutTask.Result
        if ($null -eq $raw) { $eof = $true; break }                # EOF：WSL 端程序結束
        $line = ConvertTo-CleanLine $raw
        $State.OutTask = $State.Proc.StandardOutput.ReadLineAsync()
        Invoke-WatcherLine $line
        if ($null -eq $State.Proc) { return }
    }

    if ($eof) {
        $code = '?'
        try { [void]$State.Proc.WaitForExit(2000); $code = $State.Proc.ExitCode } catch { }
        Write-Log "WSL 端程序結束（代碼 $code）"
        Stop-Watcher
        if ($State.Connected -or -not $State.LastError) {
            $msg = "WSL 端程序結束（代碼 $code），稍後自動重連"
            if ($State.LastStderr) { $msg = $msg + '：' + $State.LastStderr }
            Set-Disconnected $msg
        }
        Request-Restart
        return
    }

    # 看門狗：太久沒有任何輸出就重啟（啟動 agent-deck web 最多約 30 秒）
    $stall = [Math]::Max(120, $Config.PollSeconds * 10)
    if (($now - $State.LastLineAt).TotalSeconds -gt $stall) {
        Write-Log "已 $stall 秒沒有收到 WSL 端輸出，重新啟動"
        Stop-Watcher
        Set-Disconnected 'agent-deck 沒有回應，重新連線中…'
        Request-Restart
    }
}

# ---- 啟用 recall（Chat 檢視） ----
function Enable-Recall {
    $msg = "Chat 檢視（用 Markdown 顯示對話與表格）需要開啟 agent-deck 的 recall 設定。`n" +
           "遠端 session 的 Chat 則要「本機」和「那台 server」兩邊都開啟。`n`n" +
           "會在 agent-deck 設定檔（通常是 ~/.config/agent-deck/config.toml）加入：`n    [recall]`n    enabled = true`n" +
           "原檔會先備份成 config.toml.bak-agent-deck-desktop。`n`n" +
           "【是】本機＋所有遠端 server（透過 SSH，用 agent-deck remote list 裡的主機）`n" +
           "【否】只有本機`n【取消】不要變更"
    $ans = [System.Windows.Forms.MessageBox]::Show($msg, $AppTitle, [System.Windows.Forms.MessageBoxButtons]::YesNoCancel, [System.Windows.Forms.MessageBoxIcon]::Question)
    if ($ans -eq [System.Windows.Forms.DialogResult]::Cancel) { return }
    $withRemotes = ($ans -eq [System.Windows.Forms.DialogResult]::Yes)
    Write-Log ('使用者要求啟用 recall（含遠端：{0}）' -f $withRemotes)
    $entryArgs = ''
    if ($withRemotes) { $entryArgs = '--remotes'; Show-Balloon 'Chat 檢視' '正在開啟本機與遠端 server 的 recall，需要數十秒…' }
    try {
        Start-WslJob 'recall.sh' {
            param($Out)
            $lines = @()
            $okAny = $false
            foreach ($l in ($Out -split "`r?`n")) {
                $l = $l.Trim()
                if ($l -match '^LOCAL (DONE|ALREADY)') { $lines += '本機：已開啟'; $okAny = $true }
                elseif ($l -match '^LOCAL (.*)$') { $lines += ('本機：失敗（' + (Limit-Text $Matches[1] 60) + '）') }
                elseif ($l -match '^REMOTE (\S+) (DONE|ALREADY)') { $lines += ($Matches[1] + '：已開啟'); $okAny = $true }
                elseif ($l -match '^REMOTE (\S+) (?:FAIL )?(.*)$') { $lines += ($Matches[1] + '：失敗（' + (Limit-Text $Matches[2] 50) + '）') }
                elseif ($l -match '^REMOTES FAIL (.*)$') { $lines += ('遠端：無法取得清單（' + (Limit-Text $Matches[1] 50) + '）') }
            }
            if ($Out -eq 'TIMEOUT') { $lines += '逾時，請看記錄檔' }
            if ($lines.Count -eq 0) { $lines += ('沒有結果：' + (Limit-Text ($Out.Trim()) 120)) }
            Write-Log ('啟用 recall 結果：' + ($lines -join '；'))
            Show-Balloon 'Chat 檢視（recall）' ($lines -join "`n")
            if ($okAny -and $State.WebReady -and $State.WebMode -eq 'proxy') {
                [void](Send-AdkCommand ('http://127.0.0.1:' + $State.WebPort) '/__adk/reload')   # 開著的視窗自動重新整理
            }
        } $entryArgs 240
    } catch {
        Show-Balloon '啟用 Chat 檢視失敗' $_.Exception.Message
    }
}

# ---- 右鍵選單 ----
function New-MenuItem {
    param([string]$Text, [scriptblock]$OnClick, [bool]$Enabled = $true)
    $item = New-Object System.Windows.Forms.ToolStripMenuItem -ArgumentList $Text
    $item.Enabled = $Enabled
    if ($OnClick) { $item.Add_Click($OnClick) }
    return $item
}

function Open-InNotepad {
    param([string]$Path)
    try {
        if (-not (Test-Path -LiteralPath $Path)) { New-Item -ItemType File -Path $Path -Force | Out-Null }
        Start-Process -FilePath 'notepad.exe' -ArgumentList ('"{0}"' -f $Path)
    } catch { Write-Log "無法開啟 $Path：$($_.Exception.Message)" }
}

function Exit-Desktop {
    param([bool]$Restart = $false)
    $State.Restart = $Restart
    try { $Timer.Stop() } catch { }
    Stop-Watcher
    try { $NotifyIcon.Visible = $false } catch { }
    $AppContext.ExitThread()
}

function Update-Menu {
    $old = @($Menu.Items)
    $Menu.Items.Clear()
    foreach ($o in $old) { try { $o.Dispose() } catch { } }

    if ($State.Connected) {
        $head = '● 已連線：{0} 個 session，{1} 個等待回覆' -f $State.Total, @($State.Waiting).Count
    } elseif ($State.LastError) {
        $head = '✕ ' + (Limit-Text $State.LastError 80)
    } else {
        $head = '… 連線 WSL 中'
    }
    if ($State.Paused) { $head = $head + '（通知已暫停）' }
    $verLine = "$AppTitle v$AppVersion"
    if ($State.WslVersion -and $State.WslVersion -ne $AppVersion) { $verLine += "（WSL 端 v$($State.WslVersion)，請按「重新連線」）" }
    [void]$Menu.Items.Add((New-MenuItem $verLine $null $false))
    [void]$Menu.Items.Add((New-MenuItem $head $null $false))
    if ($Config.WebUI) {
        if ($State.WebReady) {
            $webLine = 'Web：http://127.0.0.1:' + $State.WebPort
            if ($State.WebMode -ne 'proxy') { $webLine += '（' + $(if ($State.ProxyNote) { $State.ProxyNote } else { '無並排功能' }) + '）' }
        } elseif ($State.WebError) { $webLine = 'Web：' + (Limit-Text $State.WebError 70) }
        else { $webLine = 'Web：啟動中…' }
        [void]$Menu.Items.Add((New-MenuItem $webLine $null $false))
    }
    [void]$Menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))

    if ($Config.WebUI) {
        $open = New-MenuItem '開啟 Agent Deck' { Open-AppWindow '' }
        $open.Font = New-Object System.Drawing.Font -ArgumentList $open.Font, ([System.Drawing.FontStyle]::Bold)
        [void]$Menu.Items.Add($open)
        [void]$Menu.Items.Add((New-MenuItem '重新整理 Agent Deck 視窗（套用更新）' {
            if (-not $State.WebReady) { Show-Balloon $AppTitle 'Web 介面還沒就緒'; return }
            if ($State.WebMode -ne 'proxy') { Show-Balloon $AppTitle '目前沒有代理（並排功能未啟用），請在視窗按 F5'; return }
            $n = Send-AdkCommand ('http://127.0.0.1:' + $State.WebPort) '/__adk/reload'
            if ($n -le 0) { Show-Balloon $AppTitle '找不到開著的 Agent Deck 視窗；請在視窗按 F5（Ctrl+R）' }
        }))
        [void]$Menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
    }

    $ws = @($State.Waiting)
    if ($ws.Count -eq 0) {
        [void]$Menu.Items.Add((New-MenuItem '（目前沒有等待中的 session）' $null $false))
    } else {
        foreach ($r in ($ws | Select-Object -First 15)) {
            $extra = @()
            $tool = [string](Get-Prop $r 'tool');  if ($tool) { $extra += $tool }
            $grp  = [string](Get-Prop $r 'group'); if ($grp)  { $extra += $grp }
            $mins = Get-WaitingMinutesText $r;     if ($mins) { $extra += "等了 $mins" }
            $text = '◐ ' + (Limit-Text (Get-SessionName $r) 40)
            if ($extra.Count -gt 0) { $text = $text + '   ' + ($extra -join ' · ') }
            $sid = [string](Get-Prop $r 'id')
            $item = New-MenuItem $text $null $true
            $item.Tag = $sid
            if ($Config.WebUI -and $sid) {
                $item.Add_Click({ param($s, $e) Open-AppWindow ([string]$s.Tag) })
                $item.ToolTipText = '點一下開啟這個 session'
            } else {
                $p = [string](Get-Prop $r 'path')
                if ($p) { $item.ToolTipText = $p }
            }
            [void]$Menu.Items.Add($item)
        }
        if ($ws.Count -gt 15) { [void]$Menu.Items.Add((New-MenuItem ('…還有 {0} 個' -f ($ws.Count - 15)) $null $false)) }
    }
    [void]$Menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))

    $pause = New-MenuItem '暫停通知' { $State.Paused = -not $State.Paused; Write-Log ('暫停通知：{0}' -f $State.Paused); Update-Tray }
    $pause.Checked = $State.Paused
    [void]$Menu.Items.Add($pause)
    [void]$Menu.Items.Add((New-MenuItem '測試通知' { Show-Balloon '✅ 測試通知' '看到這則訊息，代表通知功能正常。' }))
    if ($Config.WebUI) { [void]$Menu.Items.Add((New-MenuItem '啟用 Chat 檢視（recall）…' { Enable-Recall })) }

    $auto = New-MenuItem '登入 Windows 時自動常駐' {
        try {
            if (Test-Path -LiteralPath $StartupLnk) { Remove-Item -LiteralPath $StartupLnk -Force; Write-Log '已取消自動常駐' }
            else { New-AppShortcut $StartupLnk -Bg; Write-Log '已設定自動常駐' }
        } catch { Show-Balloon $AppTitle ('設定失敗：' + $_.Exception.Message) }
    }
    $auto.Checked = (Test-Path -LiteralPath $StartupLnk)
    [void]$Menu.Items.Add($auto)

    [void]$Menu.Items.Add((New-MenuItem '重新連線（重啟 WSL 端）' {
        Write-Log '使用者要求重新連線'
        Stop-Watcher; $State.Backoff = 0; $State.RestartAt = [DateTime]::MinValue
        $State.WebError = ''; $State.WebFailShown = $false
        Set-Disconnected ''
    }))
    [void]$Menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
    [void]$Menu.Items.Add((New-MenuItem '編輯設定…' { Open-InNotepad $ConfigPath }))
    [void]$Menu.Items.Add((New-MenuItem '重新啟動（套用設定）' { Exit-Desktop $true }))
    [void]$Menu.Items.Add((New-MenuItem '開啟記錄檔' { Open-InNotepad $LogPath }))
    [void]$Menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
    [void]$Menu.Items.Add((New-MenuItem '結束' { Write-Log '使用者結束程式'; Exit-Desktop $false }))
}

# ---- 建立 UI ----
$Menu = New-Object System.Windows.Forms.ContextMenuStrip
$Menu.ShowItemToolTips = $true
$Menu.Add_Opening({
    param($s, $e)
    try { Update-Menu } catch { Write-Log "選單錯誤：$($_.Exception.Message)" }
    $e.Cancel = $false
})

$NotifyIcon = New-Object System.Windows.Forms.NotifyIcon
$NotifyIcon.ContextMenuStrip = $Menu
$NotifyIcon.Add_DoubleClick({
    try {
        if ($Config.WebUI) { Open-AppWindow '' }
        else {
            $ws = @($State.Waiting)
            if ($ws.Count -eq 0) { Show-Balloon $AppTitle ('{0} 個 session，目前沒有等待回覆的。' -f $State.Total) }
            else { Show-Balloon ('{0} 個 session 等待你回覆' -f $ws.Count) (($ws | ForEach-Object { '• ' + (Get-SessionName $_) }) -join "`n") }
        }
    } catch { Write-Log "雙擊錯誤：$($_.Exception.Message)" }
})
$NotifyIcon.Add_BalloonTipClicked({
    try {
        $ids = @($State.LastBalloonIds)
        if ($Config.WebUI -and $ids.Count -gt 0) { Open-AppWindow ([string]$ids[0]) }
    } catch { Write-Log "通知點擊錯誤：$($_.Exception.Message)" }
})
Update-Tray
Update-Menu
$NotifyIcon.Visible = $true
Save-RuntimeState

$Timer = New-Object System.Windows.Forms.Timer
$Timer.Interval = 300
$Timer.Add_Tick({ try { Invoke-Tick } catch { Write-Log "監看錯誤：$($_.Exception.Message)" } })
$Timer.Start()

# 預先載入視窗工具（第一次編譯約 1 秒），之後點通知才會馬上切換
[void](Initialize-Win32)

$AppContext = New-Object System.Windows.Forms.ApplicationContext
try {
    [System.Windows.Forms.Application]::Run($AppContext)
} finally {
    try { $Timer.Stop() } catch { }
    Stop-Watcher
    foreach ($job in @($State.Jobs)) { try { $job.Proc.Kill() } catch { } }
    $State.WebReady = $false
    Save-RuntimeState
    try { $NotifyIcon.Visible = $false; $NotifyIcon.Dispose() } catch { }
    try { $Mutex.ReleaseMutex() } catch { }
    try { $Mutex.Dispose() } catch { }
    Write-Log '已結束'
}

if ($State.Restart) {
    Write-Log '重新啟動中…'
    Start-DesktopDetached -Bg
}
