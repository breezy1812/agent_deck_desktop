# 版本紀錄

版本號格式是 `主版本.次版本.修正`：

- 修正：只修 bug，例如 1.1.0 → 1.1.1
- 次版本：新增功能，例如 1.0 → 1.1
- 主版本：用法有不相容的改變

目前的版本寫在資料夾裡的 `VERSION` 檔。

## 怎麼確認自己用的是哪一版

這三個地方的版本應該一樣：

- **系統匣**：右鍵選單第一行，例如「Agent Deck Desktop v1.1.1」
- **Agent Deck 視窗**：右下角狀態列的「desktop v1.1.1」
- **安裝畫面**：標題列「Agent Deck Desktop v1.1.1 安裝」

如果視窗右下角是黃色的「desktop v1.1.0 → v1.1.1（按 F5）」，代表程式已更新，但視窗還在用舊的畫面。按 F5 即可；從 1.1.1 起，視窗也會自己重新整理一次。

## 怎麼更新

1. 把新的 zip 解壓縮，**覆蓋**原本的資料夾（不要另外放一個新資料夾）。
2. 雙擊 `Install.cmd`。它會結束舊的程式、送新檔案到 WSL，並重新啟動。
3. 看上面三個地方的版本是否一致。

---

## v1.8.1（2026-12-03）

新功能：

- **看過的本機 session 不再亮黃燈**：agent-deck 的網頁版不會記錄「已讀」（只有它自己的 TUI 會），所以本機 session 回完話後，你讀完它還是一直黃燈。現在視窗有焦點、停在某個 session 約 1.5 秒就算看過，改顯示成灰燈（側邊欄的點、標題列的狀態、Fleet 的 WAITING／IDLE 數字）；session 再次執行、或有新的動靜（以 `last_activity_at` 判斷）就回到黃燈。只改顯示，不會寫回 agent-deck，所以 agent-deck 自己的通知與 TUI 仍會把它當成等待中。遠端 session 原本就有同樣機制，現在也改成「視窗要有焦點」才算看過。可在「Aa 外觀」→「燈號」關閉。

## v1.8.0（2026-12-02）

新功能：

- **Alt+點 貼上行內程式碼**：終端機（本機與遠端）按住 Alt 點 Claude 回覆裡用反引號標出的詞，直接貼進輸入列（不按 Enter）。靠顏色辨識（256 色 153 號），被換行切開的長路徑會接起來；可在「Aa 外觀」→「終端機」關閉或改顏色編號。
- **停用 Ctrl+Z**：終端機（本機與遠端）按 Ctrl+Z 會讓 Claude Code 被丟到背景（「Run `fg`」），在網頁終端機裡很難救回來。現在預設攔下這個按鍵並提示一次；可在「Aa 外觀」→「終端機」關閉。
- **Ctrl+V 貼上不再慢半秒**：瀏覽器終端機會把 Ctrl+V 當成控制字元（0x16）送給程式，Claude Code 收到後會自己去讀系統剪貼簿，在 WSL 要花約 0.6 秒才顯示；原生終端機（Windows Terminal、TUI）則是直接貼上文字，所以不慢。現在 Desktop 的終端機（本機與遠端）攔下 Ctrl+V，改走瀏覽器貼上、以括號貼上一次送入文字（約 15 毫秒）。剪貼簿裡沒有文字、只有圖片或檔案時，仍會把 Ctrl+V 交給程式，Claude Code 的圖片貼上照常可用。可在「Aa 外觀」→「終端機」關閉，關閉後恢復原本行為。
- **對話紀錄（本機 session）**：終端機只留得住最近一萬行，更早的內容回翻不到；但 Claude 自己存了完整的對話。在 Terminal / Chat / 並排旁新增「**紀錄**」按鈕，直接在視窗內顯示（也可以用 `Alt+K` 指令面板 →「對話紀錄」開成獨立視窗，左邊多一欄 session 清單），不動原本的對話介面：第一層依**日期**分組、每次提問一張卡片（你的提問、Claude 最後回覆的摘要、動了哪些檔案、用了幾次工具、花多久），點開才載入完整內容，上面先是「結果」（最後說的話＋最長的那一段），邊做邊講的說明和工具呼叫收在「過程」裡；上方可在這個 session 內搜尋，結果同樣按日期排列並標出符合的字。唯讀，資料來自 agent-deck 回報的 Claude 對話檔，只讀 `~/.claude/projects/` 底下的 `.jsonl`；背景工作完成的自動通知併入原本那一輪，不算成你的提問。目前只支援本機的 Claude session。

## v1.7.0（2026-11-30）

新功能：

- **REMOTES 的「↻ 全部重啟」**：每台 server 的標題列多一個按鈕，確認後對那台 server 上所有 session 執行 `agent-deck remote <server> session restart <id>`（一次最多 3 個同時進行）。適合 server 重開機、tmux session 都消失之後一次救回來。進度會用通知顯示，失敗的 session 會列出原因，結束後清單自動更新。
- **遠端 session 的 Stop / Restart / Fork / Start 按鈕**：滑鼠移到 REMOTES 裡的 session 列，會出現和本機 session 一樣的小按鈕；打開 session 後，上方標題列也有。對應 `agent-deck remote <server> session start|stop|restart|fork`。操作方式和本機一致：不另外確認，Fork 命名為「原名稱-fork」。
- **idle 的 session 現在可以 Stop**：agent-deck 原本只有 running／waiting 才顯示 Stop，idle（程序其實還活著）卻顯示 Start。本機與遠端的 idle session 現在都顯示 Stop，只有 stopped／error 才顯示 Start。
- **遠端 session 看過之後不再一直閃黃燈**：agent-deck 只有自己的 TUI 會把「看過的 waiting」記成 idle，`remote attach` 和 CLI 都不會，所以遠端 session 回完話就永遠停在閃爍的 waiting。現在 Desktop 會記住「這個視窗顯示過、當下是 waiting」的遠端 session，把它畫成 idle（灰色圓點），直到它又開始執行（離開 waiting）或活動時間改變才變回 waiting。視窗最小化或在背景時不算「看過」。只改顯示：不寫入遠端，也不影響 agent-deck 自己的狀態；記錄存在這個視窗的瀏覽器設定檔，30 天後自動清除。
- **在遠端 server 建立新 session（＋ New）**：REMOTES 每台 server 的標題列多一個「＋ New」，跳出小表單：專案路徑（只能從那台 server 現有 session 用過的路徑中選，沒有現有 session 會直接提示無法建立）、標題、工具（選項來自那台 server 自己的 agent-deck）、群組，以及「建立後立刻啟動並打開」。對應 `agent-deck remote <server> add <路徑> -c <工具> -json`，建立完可接著 `session start`。不支援 worktree（agent-deck 遠端不支援）。
- **stopped 的圓點改成方形（■）**：原本和 idle 的圓點顏色太接近，不容易分辨；方形和狀態篩選用的 ■ 一致。

## v1.6.0（2026-11-29）

修正（v1.5.0 檢查出來的問題）：

- **額度數字卡在舊資料**：agent-deck 的離線快取（service worker）把 Desktop 的即時資料也存起來，之後一直回舊的，按 ↻ 也不會變。現在這些資料不再進快取，舊的快取會自動清掉。同樣的問題也影響成品面板的檔案清單、搜尋結果。
- **Esc**：一次只關最上層的面板或浮動視窗，不會同時傳到終端機（之前關掉表格浮窗時，Claude 也會收到 Esc 而中斷）。遠端 session 不再因為 Esc 被關掉，用右上角「✕ 關閉」。
- **Chat 檢視用鍵盤捲動**：`Alt+2`、按 Chat 或點一下 Chat 後，`↑ ↓ PageUp PageDown Space j k` 都是捲動對話，不會再跳到別的 session、開新增視窗。
- **終端機大量輸出**：agent 或指令印出大量文字時，背景程式和視窗的記憶體不再一直漲，`Ctrl+C` 也能馬上生效。
- **遠端終端機的 Ctrl+C**：某些情況下 Ctrl+C 傳不到程式，已修正。
- **搜尋**：
  - 所有機器用同一個連線，關掉搜尋視窗就停止所有機器上的搜尋，不會再拖慢其他畫面。
  - 注音／倉頡選字時不會搜尋到一半的字。
  - 多個詞時，要每個詞都出現的對話才算；對話紀錄很多時會標示「結果可能不完整」。
  - 中文逐字比對快很多。
- **成品面板安全性**：`.env`、`~/.codex/auth.json`、`*.pem`／`*.key` 金鑰、gh／gcloud 登入資料等不會在面板開啟；本機其他網站（例如 localhost 上的開發伺服器）不能讀取檔案或搜尋。
- **啟動**：agent-deck web 第一次沒啟動成功（連接埠被佔用等）時，30 秒後會自動再試，不用重新開機。
- 切換遠端 session 後，貼上不會變成貼兩次。
- 快速翻圖片、拖影片進度時，放棄的請求不會再佔住 SSH 連線。

新功能與改善：

- **F1 快捷鍵一覽**：Desktop 和 agent-deck 的快捷鍵都在一張表上；狀態列右邊也改成顯示 Desktop 的常用快捷鍵（取代 agent-deck 寫 ⌘ 的那幾個）。
- **`Alt+K` 指令面板**：在終端機裡也能打開（終端機會把 `Ctrl+K` 留給自己用）。面板多了「在所有對話中搜尋」（`Ctrl+Enter`）、Desktop 的功能，以及符合的**遠端 session**。
- **成品面板跟著 session**：切換 session 時，面板改顯示新 session 的檔案；按 `←`／`Backspace` 回到剛才開的檔案。
- **`Alt+M` 抓對話裡的表格**：剪貼簿沒有新的表格時，複製目前 session 最新的表格，連按會換成更早的表格；本機和遠端都可以。CSV 預覽也有「複製 Markdown」「複製到 Excel」。
- **HTML 預覽裡也能用快捷鍵**：焦點在網頁預覽時，Esc、F1、Alt+… 照樣有效。
- **額度顯示來源**：數字來自遠端時會標「@server」；兩台機器的數字差很多（可能登入不同帳號）時顯示 ⚠，詳細資料裡也會標出狀態列顯示的是哪一筆。
- **淺色主題**：Desktop 加上去的標籤、狀態、程式碼顏色在淺色主題下更清楚。
- 更新到新版本後，第一次打開視窗會顯示一次更新內容。

## v1.5.0（2026-11-29）

- **搜尋所有對話**（`Ctrl+Shift+F`，或上方的 Search）：同時搜尋本機和所有遠端 server 的對話，結果一邊到一邊顯示；`Enter` 跳到 session，`Shift+Enter` 跳過去並切到 Chat。
  - 英文詞、檔名、錯誤訊息用 agent-deck 的對話索引；含中文時另外逐字比對 Claude Code / Codex 的對話紀錄（agent-deck 的索引用空白分詞，中文詞常查不到）。
  - session 已刪除的對話會標示出來，點了改開它的工作目錄。
- **狀態列顯示訂閱用量**：Claude 與 Codex 的 5 小時 / 7 天用量，70% 變黃、90% 變紅；點一下看每台機器的詳細資料與重置時間。Claude 需要在該機器執行一次 `agent-deck hooks install`；Codex 自動讀取對話紀錄。
- **表格複製成 Markdown**：
  - 在終端機選取框線表格 → 「複製成 Markdown 表格」或「複製到 Excel」，本機與遠端都可以（tmux 的複製模式也支援）。
  - Chat 檢視的每個表格都有「複製 Markdown」「複製到 Excel」。
  - `Alt+M` 把剪貼簿裡的表格轉成 Markdown。
  - 轉出的 Markdown 依中英文寬度補空白，貼到文件裡也對齊。
- **隱藏用不到的分頁**：Conductor、Watchers（網頁版只有說明頁）預設隱藏；「Aa 外觀」可以勾選要顯示哪些分頁、要不要顯示用量。

## v1.4.0（2026-11-29）

- **外觀設定**：狀態列右下角的「Aa 外觀」或 `Alt+,` 打開，改了馬上套用，會自動記住。
  - 主題：深色、淺色、跟隨 Windows（用 agent-deck 內建的淺色配色）。
  - 強調色：8 種預設顏色，也可以自訂。
  - 介面字型（Inter、微軟正黑體、Segoe UI…）與等寬字型（Cascadia、Consolas、JetBrains Mono、更紗黑體…），也可以輸入任何已安裝的字型。
  - 終端機：字體大小、行高、配色（Tokyo Night、One Dark、Dracula、Campbell、Solarized、GitHub Light…）、游標形狀；本機和遠端終端機都會套用，tmux 也會跟著調整行列數。
  - Chat 檢視與成品面板的文字大小。
  - 開啟視窗時就套用已存的設定，不會先閃一下預設畫面。
  - 「全部還原預設」一鍵回到原本的樣子；整個視窗縮放沿用 Edge 的 `Ctrl` + 滾輪。

## v1.3.1（2026-11-29）

- 遠端終端機也能用 **Shift+Enter 換行**（輸入多行訊息，不會直接送出），跟本機 session 一樣。之前遠端按 Shift+Enter 會直接送出。
- 遠端終端機補上本機終端機原有的行為：選取文字自動複製、agent-deck 的貼上修正、agent 或 tmux 透過 OSC 52 複製的內容會進到 Windows 剪貼簿。

## v1.3.0（2026-11-29）

- **成品面板：在終端機旁邊打開 agent 做出來的檔案**（不用再切到檔案總管或另開 SSH）。
  - 終端機裡的檔名滑過去會出現底線，**Ctrl+點擊**就在右側打開。本機、遠端 session 都可以；agent 輸出的 `file://` 連結也會開在面板裡。Chat 裡 `反引號` 標出的路徑直接點即可。
  - `Alt+O` 列出這個 session 在終端機和 Chat 提到過的檔案，打字篩選、Enter 開啟，也可以從「工作目錄」瀏覽資料夾。
  - 支援圖片（`←` `→` 看同資料夾的上一張 / 下一張、縮圖模式）、影片（可拖曳進度）、音訊、PDF、HTML 報告（在沙箱裡執行，同資料夾的圖片也會載入）、Markdown、CSV 表格、Jupyter notebook、JSON 與程式碼（行號、語法上色，`檔名:行號` 會跳到那一行）。其他類型可以下載到 Windows。
  - 相對路徑以 session 的工作目錄為準；找不到時會自動在工作目錄裡搜尋。
  - 遠端檔案透過 SSH 讀取，沿用 agent-deck 已經建立的連線。`.ssh`、`.aws` 等金鑰位置一律不開。
  - 面板開著時暫時取代右側資訊欄；寬度可拖曳，會記住。
- 遠端終端機裡的網址連結會先確認再開啟（跟 agent-deck 本機終端機一致）；agent 擷取滑鼠時（例如 tmux 開了 mouse）用 Ctrl+點擊。
- 切換清單底部加上 `Alt+O` 的提示。

## v1.2.0（2026-11-29）

- **遠端 session 可以直接在視窗裡用終端機**：點左側 REMOTES 的 session，預設打開終端機，透過 SSH 執行 `agent-deck remote attach`（跟 TUI 同一條路），可以直接回覆。也支援 `Terminal | Chat | 並排`，並排的分隔線一樣可以拖曳。
  - 終端機內按 `Ctrl+Q` 中斷連線，session 仍在 server 上執行；斷線後按 Enter 重新連線。
  - 關閉畫面或切到別的 session 時，會自動結束那條 SSH 連線。
  - 連線由 agent-deck 的登入 token 保護，只接受同一個視窗發出的連線。
- **鍵盤切換 session**：
  - ``Alt+` `` 叫出像 Alt+Tab 的切換清單，包含本機與遠端，依最近使用排序，放開 Alt 就切換。
  - `Alt+W` 跳到下一個等你回覆的 session。
  - `Alt+1/2/3` 切換 Terminal / Chat / 並排。
  - 切換後游標直接停在終端機裡。
- 遠端畫面裡的 `Esc` 會傳給終端機裡的 agent，不再關閉畫面。

## v1.1.2（2026-11-29）

- 「啟用 Chat 檢視（recall）…」可以一併開啟**遠端 server** 的 recall。選【是】＝本機＋所有遠端（透過 SSH，用 `agent-deck remote list` 裡的主機），選【否】＝只有本機。完成後會逐台顯示結果，開著的視窗也會自動重新整理。
- 安裝程式偵測到有遠端 server 時，會詢問要不要一併開啟遠端的 recall。
- 修正 Command Center 底部的輸入列：原本橫跨整個視窗，蓋住左側清單最後幾列和最下方狀態列。現在對齊中間欄，並放在狀態列上方。
- 看遠端 session 時隱藏 Command Center 的輸入列（它不屬於遠端畫面）。
- 遠端 session 的 recall 提示改成說明「本機和 server 兩邊都要開」。

## v1.1.1（2026-11-29）

- 新增版本號。系統匣、視窗右下角、安裝畫面都會顯示；WSL 端與網頁增強檔也會帶版本，三邊對得起來。
- 更新後，開著的 Agent Deck 視窗會自動重新整理一次，套用新版畫面。
- 系統匣新增「重新整理 Agent Deck 視窗（套用更新）」。
- 網頁增強檔的網址帶版本號（`desktop.js?v=1.1.1`），瀏覽器不會再用到舊的快取。
- 左側 REMOTES 讀不到遠端清單時（例如登入過期），會顯示原因，不再整區消失。

## v1.1.0（2026-11-29）

- 左側清單新增「REMOTES」：依 server、群組列出其他 server 的 session，有狀態燈與等待數，也會跟著左上的 filter 篩選。
- 點遠端 session，以 Markdown 顯示它的對話（唯讀），並提供「複製 attach 指令」。Fleet 頁的遠端卡片也可以點。
- 修正點通知會重複開出 Agent Deck 視窗：改用列舉視窗的方式找出已開的視窗；視窗開啟中 15 秒內不會再開第二個。

## v1.0.0（2026-11-29）

- 第一版 Agent Deck Desktop。
  - 在 WSL 背景啟動 agent-deck web，用 Edge App 模式開成獨立視窗。
  - Terminal 與 Markdown Chat 並排，可拖曳分隔線。
  - waiting 通知，點通知切換到該 session。
  - 安裝程式可順便開啟 recall（Chat 檢視）。
- 取代先前的「Agent Deck 通知器」（v0.x，只有系統匣通知）。安裝時會自動移除舊版。
