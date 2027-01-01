# Rust 桌面預覽版

這是從 v1.11.0 分出的開發版本。請從這個工作樹使用 **Preview.cmd**。舊版的 Install.cmd、Uninstall.cmd、VBS 與 PowerShell 啟動器仍指向共用的正式環境，請勿用它們測試隔離性。

## 使用方式

Windows x64 需要 WebView2 Runtime、可從 PATH 執行的 Python 3.7+，以及 Rust stable、rustfmt 和 Windows 連結工具。可使用 MSVC 與 Windows SDK。使用 GNU 工具鏈時需要完整的 MinGW-w64，啟動腳本會將 WebView2Loader.dll 複製到 debug 目錄。這台開發機的工具鏈放在 target/tools 和 target/mingw64，未納入 Git。清除 target 也會刪除這份工具鏈。

- 雙擊 Preview.cmd 會建置並開啟預覽。點視窗的關閉按鈕後，從系統匣開啟或選「結束預覽」。開發期間請保留命令列視窗。
- 在 PowerShell 執行 `.\Preview.cmd --test` 可執行格式檢查、Python 測試、Rust 測試和隱藏的 WebView2 載入測試。首次建置需要下載 Cargo 套件。
- `.\Preview.cmd --wsl` 會透過 WSL watcher 和代理執行假的 agent-deck（preview/demo-agent-deck.py）。Build desktop 每 10 秒在執行中與等待中之間切換，可用來測試通知和點擊跳轉。工作樹需位於本機磁碟，WSL 需將它掛載在 /mnt。
- `.\Preview.cmd --wsl --profile <名稱>` 會改接 WSL 內真正的 agent-deck。它會為該 profile 另外啟動一個 agent-deck web，畫面中的操作會影響真實 session，請使用測試 profile。**遠端主機是所有 profile 共用的**：REMOTES 區塊仍會列出真正的遠端 session，停止、重啟和「全部重啟」都會實際執行，測試時請勿操作。
- 執行 `.\Preview.cmd --test-wsl` 可測試 WSL watcher，以及從通知到切換 session 的流程（以模擬點擊代替真正的 Windows 通知）。需要預設的 WSL 發行版，以及其中的 bash、python3 和 tmux。測試使用假的 agent-deck，不需要安裝正式版。
- 未加 `--wsl` 時只有固定的測試資料，沒有 SSH、真正的終端機或檔案預覽。每次啟動的連接埠不同，列入允許清單的偏好會由 Windows 端還原。各模式共用單一執行個體，切換前請先結束預覽。

## 隔離方式

- crates/core 是無 I/O 的事件解析與等待通知規則。測試使用合成的 watcher 輸出。
- crates/watcher 透過 wsl.exe 執行 wsl/desktop.sh，負責重連、看門狗和結束程序。預覽程式只在 `--wsl` 模式使用它，並放在 ~/.cache/agent-deck-preview（自動測試用 ~/.cache/adk-watcher/smoke）。它拒絕正式版的 WSL 目錄與 8440、8441 埠。整合測試各自使用 ~/.cache/adk-watcher-test 下的獨立目錄和隨機埠，結束後刪除。
- crates/desktop 只啟動同一工作樹的 preview/server.py。Python 以隔離模式執行，綁定 127.0.0.1 的隨機埠。Rust 只接受該程序輸出的本機 URL，並排除 8440、8441。預設模式不呼叫 WSL。執行時不讀正式版 token。只有明確選擇匯入才會讀正式版設定，只有安裝腳本會管理捷徑。
- `--wsl` 每次啟動會產生新的 token 和隨機埠。代理是真的，所以使用量等面板可能讀取 WSL 使用者的本機資料。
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
- 結束預覽後執行 `Preview.cmd --migrate-settings` 可一次複製舊設定中的發行版、agent-deck 指令、輪詢秒數、通知冷卻、忽略狀態和視窗大小，會取代預覽版 settings.json。原始檔保持不變。Profile 必須由命令列明確指定，Demo 固定使用測試指令。設定檔損壞或找不到舊版設定時仍會啟動，並以 Windows 通知說明。損壞的檔案不會被改動。
- 斷線時保留要打開的 Session，包括已點選但頁面尚未確認切換的。代理恢復後如連接埠改變，會保留 Session 路徑並切換頁面。正常切換優先使用背景命令，等待 3 秒確認路徑，原位置未變才改用導覽。

## Rust 代理與驗證

先在 WSL 執行 `bash crates/backend/verify.sh`，回到 Windows 執行 `Preview.cmd --wsl --rust-proxy`。可攜版已附 Linux x64 執行檔，直接執行 `adk-preview.exe --wsl --rust-proxy` 即可。未加此參數會使用原本的 Python 代理。

Rust 處理入口、靜態檔、health、poll、bye、open 和 reload，並轉送 HTTP、SSE 和 WebSocket。Python 相容層繼續負責 HTML 注入、SSH、PTY、對話搜尋、成品存取與用量查詢。Rust 入口仍需 WSL 中的 Python 3。可在移除參數後重啟回到原本的代理。

- `Preview.cmd --test-backend` 測試新代理與 WebView2 的通知跳轉。
- `packaging\Verify.ps1` 執行兩個工作區的格式檢查、Clippy、測試和 Release 編譯，驗證安裝及回退後建立壓縮檔。建置需 Windows、WSL 及各自的 Rust 工具鏈。
- 加上 `-Audit` 使用 cargo-audit 掃描兩份 lockfile。加上 `-RealProfileTest` 使用已安裝的 agent-deck，在獨立的臨時 HOME 建立測試 profile，檢查登入、Session、網頁、下載與分段讀取。
- 仍需以互動方式驗收 Windows 通知點擊、輸入法、真實剪貼簿、多螢幕及遠端 SSH。Windows 版尚未簽章，請保留正式版以便回退。
