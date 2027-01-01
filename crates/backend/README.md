# WSL Rust 代理

這個獨立的 Cargo workspace 在 Linux 內建置，避免 Windows 桌面版的測試結果掩蓋 Linux 端的失敗。需要 Rust stable、rustfmt、Clippy、系統連結器和 Python 3。

在 WSL 的 crates/backend 目錄執行以下命令。若此工作樹已安裝隔離工具鏈，先執行第一段。不要把這些設定寫入登入 shell。刪除 target 也會刪除隔離工具鏈。

```bash
if test -x "$PWD/target/tools/cargo/bin/cargo"; then
  export CARGO_HOME="$PWD/target/tools/cargo"
  export RUSTUP_HOME="$PWD/target/tools/rustup"
  export PATH="$CARGO_HOME/bin:$PATH"
fi
```

```bash
cargo fmt --all --check
cargo clippy --release --all-targets --locked -- -D warnings
cargo test --release --locked
cargo build --release --locked
python3 -I -B smoke.py
```

Smoke test 啟動編譯好的 Linux 程式與暫時的本機 socket，驗證靜態檔、HTTP 請求與回覆、SSE 即時傳輸、WebSocket 升級與雙向傳送、上游失聯，以及命令通道與權杖驗證。它不會啟動 agent-deck。

## 啟動介面

- `--listen 127.0.0.1:<port>` 指定瀏覽器連接埠，可用 0 自動選擇。成功後在 stdout 印出 `LISTEN 127.0.0.1:<port>`。
- `--upstream 127.0.0.1:<port>` 指向 Python 相容代理。兩端連接埠必須不同，且皆排除 8440 和 8441。
- `--static <目錄>` 在啟動時只載入 desktop.js、desktop.css 和 appearance.js。更新這些檔案後請重啟。
- 同時提供 `--token-file <檔案>` 與 `--app-version <版本>` 才啟用 Rust 的 health、poll、bye、open 和 reload。兩者都省略時交給上游。open 與 reload 必須提供 X-ADK-Token。
- `--parent-pid <pid>` 會在啟動時及每 500 毫秒檢查 Linux 父程序，父程序消失後結束。

## 相容性與限制

一個連線處理一個瀏覽器請求，保留 Host 與 Origin。登入、HTML 注入、遠端終端機、檔案、搜尋、用量等功能仍由 Python 與 agent-deck 提供。瀏覽器與桌面命令必須使用同一個前端，避免輪詢和命令分散在不同程序。

上限為 256 個同時連線、64 KiB 請求標頭、128 個標頭欄位、每個靜態檔 4 MiB。命令通道最多保留 128 個用戶端（90 秒）、64 筆命令（15 秒），命令 body 最多 4096 bytes。讀取標頭、轉送標頭和本機回覆的逾時為 30 秒，連接上游為 3 秒。轉送內容沒有單次寫入逾時，兩個方向都閒置超過一小時才會關閉連線。
