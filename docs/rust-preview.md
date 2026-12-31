# Rust 桌面預覽版

這是從 v1.11.0 分出的開發版本。請從這個工作樹使用 **Preview.cmd**。舊版的 Install.cmd、Uninstall.cmd、VBS 與 PowerShell 啟動器仍指向共用的正式環境，請勿用它們測試隔離性。

## 使用方式

Windows x64 需要 WebView2 Runtime、可從 PATH 執行的 Python 3.7+，以及 Rust stable、rustfmt 和 Windows 連結工具。可使用 MSVC 與 Windows SDK。使用 GNU 工具鏈時需要完整的 MinGW-w64，啟動腳本會將 WebView2Loader.dll 複製到 debug 目錄。這台開發機的工具鏈放在 target/tools 和 target/mingw64，未納入 Git。清除 target 也會刪除這份工具鏈。

- 雙擊 Preview.cmd 會建置並開啟預覽。點視窗的關閉按鈕後，從系統匣開啟或選「結束預覽」。開發期間請保留命令列視窗。
- 在 PowerShell 執行 `.\Preview.cmd --test` 可執行格式檢查、Python 測試、Rust 測試和隱藏的 WebView2 載入測試。首次建置需要下載 Cargo 套件。
- 只有測試資料。選取 Review changes 或 Build desktop，可切換範例內容。沒有 SSH、真正的終端機、檔案預覽或 Windows 通知。每次啟動的連接埠不同，網頁偏好設定可能不會保留。

## 隔離方式

- crates/core 是無 I/O 的事件解析與等待通知規則。測試使用合成的 watcher 輸出。
- crates/desktop 只啟動同一工作樹的 preview/server.py。Python 以隔離模式執行，綁定 127.0.0.1 的隨機埠。Rust 只接受該程序輸出的本機 URL，並排除 8440、8441。程式不呼叫 WSL、不讀正式版 token 或設定、不建立捷徑。
- 視窗僅允許同源導覽，拒絕彈出新視窗。預覽 WebView 沒有獲授 Tauri 命令權限。結束時關閉子程序 stdin，逾時只回收自己建立的子程序。
- preview/sessions.json 同時供 Rust 系統匣和 Python 模擬 API 使用。靜態資源來自此工作樹的 wsl/static。模擬頁面只重建部分上游 DOM，無法證明所有上游介面均相容。

## 切換正式版前

1. 以獨立 WSL 目錄、測試 profile 和假 agent-deck 指令驗證部署、程序清理、斷線與重啟。不可重用正式 PID 檔。
2. 接上實際 watcher 和通知點擊跳轉，驗證登入、終端機輸入、剪貼簿、下載、快捷鍵、外部視窗和設定遷移。
3. 加入安裝與升級測試，確認可回到舊版後再切換。
