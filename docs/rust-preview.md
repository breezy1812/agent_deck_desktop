# Rust 桌面預覽版

## 日常使用與切換

1. 解壓縮 AgentDeckPreview.zip，執行 **Install.cmd**。它會安裝到 `%LOCALAPPDATA%\Programs\AgentDeckPreview`、在開始功能表建立「Agent Deck (Rust)」並開啟。如果舊版設定了登入時自動啟動，會改由 Rust 版啟動。
2. 從舊版的系統匣圖示選「結束」。兩個版本同時執行時，每則通知都會出現兩次。
3. 第一次啟動會匯入舊版的發行版、agent-deck 指令、Profile、輪詢、冷卻、忽略狀態和視窗大小，之後以 `%LOCALAPPDATA%\AgentDeckPreview\settings.json` 為準。

要回到舊版，先從系統匣結束 Rust 版，再執行 **Uninstall.cmd**。它會還原舊版的自動啟動。舊版程式和設定全程不受影響。外觀設定、待處理清單和已讀狀態存在各自的瀏覽器資料中，兩邊不會互通。

- 這個模式的參數是 `--live`，使用固定的 8450 和 8451 埠，待處理清單和已讀狀態才能在重新啟動後保留。埠被占用時會等 6 秒，仍無法使用就改用隨機埠，那次執行會從空白狀態開始。
- 系統匣圖示：灰藍色 A 表示沒有等待中的 session，橘色數字是等待回覆的數量，灰色表示暫停通知，紅色驚嘆號表示斷線，刪節號表示連線中。
- 「設定與排解」選單可切換登入時自動啟動（僅限安裝版）、編輯設定、開啟記錄檔、重新整理視窗，以及重新啟動並重新連線。修改設定後需要重新啟動。
- 介面預設為簡潔版面，並隱藏右側欄（按右上角的按鈕或 `]` 可以打開）。在「Aa 外觀」的「版面」可換回完整版面。狀態列只在連線中斷時顯示連線狀態，遠端主機的「New」和「全部重啟」會在滑鼠移到主機名稱時出現。
- 沒有移植舊版選單的「啟用 Chat 檢視」。recall 尚未開啟時，請從舊版開啟一次。

## 開發

這是從 v1.11.0 分出的開發版本。請從這個工作樹使用 **Preview.cmd**。舊版的 Install.cmd、Uninstall.cmd、VBS 與 PowerShell 啟動器仍指向共用的正式環境，請勿用它們測試隔離性。

## 使用方式

Windows x64 需要 WebView2 Runtime、可從 PATH 執行的 Python 3.7+，以及 Rust stable、rustfmt 和 Windows 連結工具。可使用 MSVC 與 Windows SDK。使用 GNU 工具鏈時需要完整的 MinGW-w64，啟動腳本會將 WebView2Loader.dll 複製到 debug 目錄。這台開發機的工具鏈放在 target/tools 和 target/mingw64，未納入 Git。清除 target 也會刪除這份工具鏈。

- 雙擊 Preview.cmd 會建置並開啟預覽。點視窗的關閉按鈕後，從系統匣開啟或選「結束 Agent Deck」。開發期間請保留命令列視窗。
- 在 PowerShell 執行 `.\Preview.cmd --test` 可執行格式檢查、Python 測試、Rust 測試和隱藏的 WebView2 載入測試。首次建置需要下載 Cargo 套件。
- `.\Preview.cmd --wsl` 會透過 WSL watcher 和代理執行假的 agent-deck（preview/demo-agent-deck.py）。Build desktop 每 10 秒在執行中與等待中之間切換，可用來測試通知和點擊跳轉。工作樹需位於本機磁碟，WSL 需將它掛載在 /mnt。
- `.\Preview.cmd --wsl --profile <名稱>` 會改接 WSL 內真正的 agent-deck。它會為該 profile 另外啟動一個 agent-deck web，畫面中的操作會影響真實 session，請使用測試 profile。**遠端主機是所有 profile 共用的**：REMOTES 區塊仍會列出真正的遠端 session，停止、重啟和「全部重啟」都會實際執行，測試時請勿操作。
- 執行 `.\Preview.cmd --test-wsl` 可測試 WSL watcher，以及從通知到切換 session 的流程（以模擬點擊代替真正的 Windows 通知）。需要預設的 WSL 發行版，以及其中的 bash、python3 和 tmux。測試使用假的 agent-deck，不需要安裝正式版。
- 未加 `--wsl` 時只有固定的測試資料，沒有 SSH、真正的終端機或檔案預覽。每次啟動的連接埠不同，列入允許清單的偏好會由 Windows 端還原。各模式共用單一執行個體，切換前請先結束預覽。

## 隔離方式

- crates/core 是無 I/O 的事件解析與等待通知規則。測試使用合成的 watcher 輸出。
- crates/watcher 透過 wsl.exe 執行 wsl/desktop.sh，負責重連、看門狗和結束程序。預覽程式只在 `--wsl` 模式使用它，並放在 ~/.cache/agent-deck-preview（自動測試用 ~/.cache/adk-watcher/smoke）。它拒絕正式版的 WSL 目錄與 8440、8441 埠。整合測試各自使用 ~/.cache/adk-watcher-test 下的獨立目錄和隨機埠，結束後刪除。
- crates/desktop 只啟動同一工作樹的 preview/server.py。Python 以隔離模式執行，綁定 127.0.0.1 的隨機埠。Rust 只接受該程序輸出的本機 URL，並排除 8440、8441。預設模式不呼叫 WSL。執行時不讀正式版 token。只有 `--live` 第一次啟動或明確選擇匯入才會讀正式版設定，只有安裝腳本會管理捷徑。
- 每次啟動會產生新的 token。除了 `--live`，連接埠也是隨機的。代理是真的，所以使用量等面板可能讀取 WSL 使用者的本機資料。
- Windows 通知需要在 HKCU\Software\Classes\AppUserModelId\dev.agentdeck.desktop.preview 寫入顯示名稱。結束預覽時會清除已送出的通知，這個機碼會保留。
- 視窗只能載入預覽自己的網址，也只有這些網址能開新視窗。其他 http 和 https 連結會交給預設瀏覽器，其餘協定一律擋下。僅主頁、群組與 Session 頁可取得本次的剪貼簿讀取許可。在終端機按右鍵只會開啟視窗的選單，不會傳給 tmux。焦點在終端機時，Ctrl+F、F5 等按鍵會送進 shell，在終端機以外才是瀏覽器快捷鍵。預覽 WebView 沒有獲授 Tauri 命令權限。Fixture 關閉時會關閉子程序 stdin，Watcher 會等待自己的 wsl.exe 結束。
- preview/sessions.json 同時供 Rust 系統匣和 Python 模擬 API 使用。靜態資源來自此工作樹的 wsl/static。模擬頁面只重建部分上游 DOM，無法證明所有上游介面均相容。

## Watcher 的使用限制

- 部署目錄只接受 `.cache/agent-deck-preview`、`.cache/adk-watcher/<名稱>` 或測試專用的 `.cache/adk-watcher-test/<名稱>`。不同發行版也請使用不同名稱。Windows 暫存目錄中的鎖檔會在 watcher 或程序結束時自動刪除。
- 部署前會檢查實際路徑與符號連結。`~/.cache` 本身可以是連到其他位置的符號連結，其下的部署目錄不行。所有檔案解碼成功後才逐檔替換。若替換途中中斷，可能同時存在兩個版本的檔案，下一次部署會重新寫入。
- `Watcher::stop()` 立即傳回背景執行緒的 handle。離開應用程式或重用同一目錄前，請在背景呼叫 `join()`，等待 Windows 端回收 wsl.exe。直接丟棄 watcher 只會要求停止。WSL 內的程序會在下次寫入時自行清理。

## 設定與生命週期

- WSL 的連接埠要稍後才能從 Windows 連上，所以會先確認網頁有回應（最多等 10 秒）才開啟視窗。頁面還沒有內容時，視窗會顯示載入訊息，超過 10 秒會提供重新載入。代理會讓 Google Fonts 不阻擋畫面，所以連不上外部網路時仍可立即使用，只是改用系統字型。代理失效、改用直連模式時沒有這項處理。
- 使用 `--background` 會先啟動系統匣，點選後才開視窗。按關閉會隱藏主視窗，請由系統匣結束。
- 預覽版將偏好設定、視窗狀態和診斷紀錄存放於 `%LOCALAPPDATA%\AgentDeckPreview`。偏好包含外觀、分割比例、側欄與成品面板。視窗在代理與直連埠之間切換時，會沿用最新的偏好。Session 歷史、路徑、已讀狀態與憑證不跨連接埠複製。
- `--live` 第一次啟動會自動匯入舊版設定，包含 Profile。加上 `--migrate-settings` 可再匯入一次並取代 settings.json。在其他模式執行時不會匯入 Profile，必須由命令列明確指定，Demo 固定使用測試指令。原始檔保持不變。設定檔損壞或找不到舊版設定時仍會啟動，並以 Windows 通知說明。損壞的檔案不會被改動。
- 斷線時保留要打開的 Session，包括已點選但頁面尚未確認切換的。代理恢復後如連接埠改變，會保留 Session 路徑並切換頁面。正常切換優先使用背景命令，等待 3 秒確認路徑，原位置未變才改用導覽。

## Rust 代理與驗證

先在 WSL 執行 `bash crates/backend/verify.sh`，回到 Windows 執行 `Preview.cmd --wsl --rust-proxy`。可攜版已附 Linux x64 執行檔，直接執行 `adk-preview.exe --wsl --rust-proxy` 即可。未加此參數會使用原本的 Python 代理。

Rust 處理入口、靜態檔、health、poll、bye、open 和 reload，並轉送 HTTP、SSE 和 WebSocket。Python 相容層繼續負責 HTML 注入、SSH、PTY、對話搜尋、成品存取與用量查詢。Rust 入口仍需 WSL 中的 Python 3。可在移除參數後重啟回到原本的代理。

- `Preview.cmd --test-backend` 測試新代理與 WebView2 的通知跳轉。
- `packaging\Verify.ps1` 執行兩個工作區的格式檢查、Clippy、測試和 Release 編譯，驗證安裝及回退後建立壓縮檔。建置需 Windows、WSL 及各自的 Rust 工具鏈。
- 加上 `-Audit` 使用 cargo-audit 掃描兩份 lockfile。加上 `-RealProfileTest` 使用已安裝的 agent-deck，在獨立的臨時 HOME 建立測試 profile，檢查登入、Session、網頁、下載與分段讀取。
- 仍需以互動方式驗收 Windows 通知點擊、輸入法、真實剪貼簿、多螢幕及遠端 SSH。Windows 版尚未簽章，請保留正式版以便回退。
