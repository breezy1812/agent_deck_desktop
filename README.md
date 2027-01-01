<div align="center">

# 🖥️ Agent Deck Desktop

**把 WSL 裡的 [agent-deck](https://github.com/asheshgoplani/agent-deck) 變成 Windows 桌面程式**
用獨立視窗管理所有 agent session，不用再開終端機或 PowerShell。

![Platform](https://img.shields.io/badge/platform-Windows%2010%20%7C%2011-0078D4?logo=windows&logoColor=white)
![WSL](https://img.shields.io/badge/requires-WSL-orange?logo=linux&logoColor=white)
![Shell](https://img.shields.io/badge/PowerShell-5.1-5391FE?logo=powershell&logoColor=white)
![Browser](https://img.shields.io/badge/Microsoft%20Edge-App%20mode-0C8484?logo=microsoftedge&logoColor=white)

<img src="docs/split-view.png" alt="並排檢視" width="900">

<sub>截圖裡的 session 是測試資料，介面是 agent-deck 本身的 Web UI 加上本工具的「並排」功能。</sub>

</div>

---

## 📑 目錄

[功能](#功能) ・ [Rust 版](#rust-版) ・ [需求](#需求) ・ [安裝](#安裝) ・ [使用](#使用) ・ [快捷鍵](#快捷鍵盡量不用滑鼠) ・ [設定](#設定) ・ [運作方式](#運作方式) ・ [疑難排解](#疑難排解) ・ [版本與更新](#版本與更新) ・ [移除](#移除)

<a id="功能"></a>
## ✨ 功能

- **獨立視窗**：用 Microsoft Edge 的 App 模式開啟，有自己的工作列圖示，看起來就是一般的 Windows 程式。
- **Terminal 和 Markdown 並排**：session 上方多了「並排」按鈕。左邊是終端機（照常輸入、回覆 agent），右邊是 Chat 檢視：用 Markdown 顯示對話，表格、程式碼區塊都排好版。中間的分隔線可以拖曳調整比例。
- **等待回覆通知**：session 從 running 變成 waiting 時，右下角跳出 Windows 通知。**點通知就直接開啟那個 session**。
- **其他 server 的 session 也能直接操作**：左側清單最下面多一區「REMOTES」，依 server（再依群組）列出遠端 session、狀態燈和等待數。點一下就打開它的**終端機**（透過 SSH，跟 TUI 的 remote attach 同一條路），可以直接回覆；也能切到 Chat 或並排。Fleet 頁的遠端卡片也可以點。
- **不用滑鼠切換 session**：按 ``Alt+` `` 叫出像 Alt+Tab 的切換清單（本機＋遠端），`Alt+W` 直接跳到下一個等你回覆的 session，`Alt+1/2/3` 切換 Terminal / Chat / 並排。
- **成品面板：在終端機旁邊打開 agent 做出來的檔案**：在終端機裡 **Ctrl+點擊** 檔名（例如 `outputs/…/rgb_0000.png`、`street_builder.py:42`），右側就會打開預覽。圖片、影片、PDF、HTML 報告、Markdown、CSV、Jupyter notebook、程式碼都能直接看；遠端 server 上的檔案也可以（透過 SSH 讀取）。按 `Alt+O` 列出這個 session 提到過的所有檔案。
- **外觀可以自己調**：底部狀態列的「Aa 外觀」（或 `Alt+,`）可以選深色 / 淺色主題、強調色、介面字型、等寬字型，調整終端機字體大小、行高、配色與游標，以及 Chat / 預覽的文字大小。改了馬上套用，會自動記住。
- **搜尋所有對話**：`Ctrl+Shift+F`（或上方的 Search）同時搜尋本機和所有遠端 server 的對話內容，中文也找得到，按 Enter 直接跳到那個 session。
- **對話紀錄（像筆記本一樣回頭找討論）**：終端機回翻有行數上限，更早的內容看不到；這個獨立頁面直接讀 Claude 存下的完整對話，依日期分組、每次來回一張卡片，點開才看完整內容，也能在 session 內搜尋。
- **狀態列顯示訂閱用量**：右下角顯示 Claude、Codex 的 5 小時 / 7 天用量，快用完時變黃、變紅。
- **表格複製成 Markdown**：在終端機選取 agent 畫的框線表格，或在 Chat 檢視的表格上，一鍵複製成對齊好的 Markdown，或直接貼進 Excel。
- **F1 看所有快捷鍵**：狀態列右邊列出常用的幾個，按 F1 看完整的一張表。
- agent-deck Web 介面原有的功能都能用：session 清單與狀態、新增 / 停止 / 重啟 / Fork session、命令面板（`Alt+K`，終端機外也可以按 `Ctrl+K`）、Fleet 看板、Costs 等。

<a id="rust-版"></a>
## 🦀 Rust 版（開發中）

除了本頁介紹的 PowerShell 版，還有一個用 Rust 和 Tauri 重寫的版本，放在 [`refactor/rust-preview`](https://github.com/breezy1812/agent_deck_desktop/tree/refactor/rust-preview) 分支。已經可以日常使用，但還沒有正式發行，也沒有簽章。

- **原生視窗**：使用 WebView2，不再依賴 Edge 的 App 模式。
- **系統匣圖示**：直接顯示等待回覆的 session 數量，以及斷線或暫停通知的狀態。
- **狀態更清楚**：已經答完、但還在等背景工作的 session 會標示「等背景」，和「思考中」、「等你回覆」分開。
- **簡潔版面**：預設隱藏右側欄，可在「Aa 外觀」換回完整版面。
- **可以切換回來**：首次啟動會匯入 PowerShell 版的設定，原本的程式和設定不會被更動。請不要同時執行兩個版本，否則每則通知會出現兩次。

目前沒有提供下載，需要自行建置（Windows x64，Windows 和 WSL 都要有 Rust 工具鏈）。建置、安裝和已知限制請看 [Rust 版說明](https://github.com/breezy1812/agent_deck_desktop/blob/refactor/rust-preview/docs/rust-preview.md)。

**以下的需求、安裝和設定都是針對 PowerShell 版。**

<a id="需求"></a>
## 📋 需求

- Windows 10 / 11，內建的 Windows PowerShell 5.1 與 Microsoft Edge
- WSL 內需要：
  - **新版 agent-deck**（要支援 `agent-deck web`）。舊版請在 WSL 執行 `agent-deck update`
  - tmux（agent-deck 本來就需要）
  - python3（「並排」與「點通知跳 session」會用到；Ubuntu 預設已有，沒有的話執行 `sudo apt install python3`）

<a id="安裝"></a>
## 🚀 安裝

1. 把資料夾解壓縮到固定位置，例如 `%USERPROFILE%\AgentDeckDesktop`（之後不要搬動，捷徑會指向這裡）。
2. 雙擊 **Install.cmd**。安裝程式會：
   - 檢查 WSL 裡的 agent-deck、tmux、python3
   - 詢問要不要開啟 **Chat 檢視**（會在 agent-deck 設定檔加入 `[recall] enabled = true`，原檔會先備份）
   - 建立開始功能表捷徑「**Agent Deck**」，並設定登入 Windows 時自動在系統匣常駐
   - 如果裝過舊版「Agent Deck 通知器」，會停止它並移除它的捷徑，避免重複通知
3. 幾秒後 Agent Deck 視窗會自動開啟。

<a id="使用"></a>
## 📖 使用

- **開啟視窗**：開始功能表的「Agent Deck」，或雙擊系統匣圖示。視窗已經開著的話，會把它叫到最前面。
- **並排**：選一個 session，按上方的 `Terminal | Chat | 並排` 裡的「並排」。按 Terminal 或 Chat 就回到單一畫面。設定會被記住。
- **通知**：session 變成 waiting 時跳通知，點通知直接切換到那個 session。系統匣右鍵選單也會列出所有等待中的 session，點一下就能開啟。
- **遠端 session**：左側「REMOTES」點一下，打開它的終端機，直接打字回覆。上方的 `Terminal | Chat | 並排` 和本機 session 一樣。終端機裡按 `Ctrl+Q` 會中斷連線，session 本身會繼續在 server 上執行；連線斷掉時，在終端機按 Enter 就重新連線。按「✕ 關閉」或切到其他 session 就回到原畫面。左上的 filter 也會篩選遠端 session。
  滑鼠移到遠端 session 那一列，右側會出現和本機 session 一樣的小按鈕：**Stop**（已停止或出錯的 session 顯示 **Start**）、**Restart**、**Fork**；打開 session 後，上方標題列也有同樣的按鈕。和本機一樣不會再確認；Fork 會建立名為「原名稱-fork」的新 session，是否可用取決於遠端 agent-deck 和該 session 的工具。server 重開後若原本的程序已停止，按 **Start** 再回終端機按 Enter 連線。
  ![遠端 session：終端機與 Chat 並排](docs/remote-view.png)

- **在遠端建立新 session**：REMOTES 裡每台 server 的標題列有「＋ New」。路徑只能從那台 server 上現有 session 用過的路徑中選（沒有現有 session 就無法建立）；工具清單來自那台 server 自己的 agent-deck；勾選「建立後立刻啟動並打開」會直接進入新 session。遠端不支援 worktree。
- **遠端 session 的「已看過」**：遠端 session 回完話會是 waiting（閃爍的黃燈）。你在 Desktop 打開並看過它之後，圓點會改成 idle（灰色），直到它再次執行或有新活動才變回 waiting（視窗最小化時不算看過）。這是 Desktop 自己記住的顯示，不會改動遠端 agent-deck 的狀態。如果它在兩次更新（約 10 秒）之間又跑完一輪，可能不會變回 waiting。
- **對話紀錄**：打開一個本機 session，按 Terminal / Chat / 並排那一排最右邊的 **「紀錄」** 按鈕，就在同一個視窗裡顯示這個 session 的紀錄（再按一次，或按 Terminal / Chat / 並排，就回到原本畫面；切到別的 session 也會自動關掉）。想在另一個視窗瀏覽、或換看別的 session，用 `Alt+K` 選「對話紀錄」（會開新視窗，左邊有 session 清單）。第一層是**日期**（預設只展開最近兩天，上方「日期」按鈕可全部展開／收合），第二層是每一次提問：你問了什麼、Claude 最後怎麼回、動了哪些檔案、用了幾次工具、花了多久。**點一張卡片才載入完整內容**：上面先是「結果」（Claude 最後說的話，加上整輪裡最長的那一段，因為報告常在中間、最後只補一句），Claude 邊做邊講的說明和工具呼叫收在下面的「過程：N 次工具、M 則說明」，要看再點；搜尋時如果符合的字在「過程」裡，會自動展開。「最長那段」是推測，不是 Claude 標記的，所以過程不會被刪掉，只是收合。上方搜尋框（或按 `/`）在這個 session 的所有提問與回覆裡找，結果同樣依日期排列、標出符合的字。內容來自 Claude 自己存的對話檔，所以不受終端機捲動行數限制，也看得到被 `/compact` 壓縮掉的原文。
  - 唯讀，只讀 `~/.claude/projects/` 底下的對話檔。目前只支援**本機**的 Claude session；其他工具（沒有 Claude 對話檔）在清單裡是灰色。
  - 如果 session 曾經重新啟動並開了新的 Claude 對話，這裡只會顯示目前這一個對話檔的內容。
  - 背景工作完成的自動通知會併進原本那一輪，不會當成你的提問；AI 的「思考」內容 Claude 不會存，所以看不到。
- **重啟整台 server 的 session**：REMOTES 裡每台 server 的標題列有「↻ 全部重啟」，按下並確認後，會對那台 server 上所有 session 執行 `agent-deck remote <server> session restart <id>`（同時最多 3 個）。server 重開機後 tmux session 都消失時很有用。進度以通知顯示，失敗的會列出原因。

- **成品面板**（agent 產生的檔案）：
  - 終端機裡的檔名滑過去會出現底線，**按住 Ctrl 點一下**就在右側打開。本機和遠端 session 都可以，Chat 裡用 `反引號` 標出的路徑直接點即可。
  - 相對路徑（例如 `outputs/plot.png`）以 session 的工作目錄為準；找不到時會在工作目錄裡搜尋同名路徑，只有一個就直接打開，有好幾個會讓你選。
  - `Alt+O`：列出這個 session 在終端機與 Chat 提到過的檔案（最新的在上面），打字篩選、`Enter` 開啟。第一列「工作目錄」可以直接瀏覽資料夾。
  - 切換到別的 session 時，面板會改列出那個 session 的檔案；按 `Backspace` 回到剛才開的檔案。
  - 預覽 HTML 報告時，焦點在網頁裡也可以按 Esc 關閉面板、按 F1 等快捷鍵。
  - 圖片可以用 `←` `→` 看同一個資料夾裡的上一張 / 下一張（例如一連串的 frame），點圖片切換原始大小。資料夾可以切成縮圖（`Ctrl+G`）。
  - 右上角：清單、所在資料夾、重新載入（agent 重新產生檔案後按一下）、下載（存到 Windows 的「下載」）、在新視窗開啟。左邊緣可以拖曳調整寬度，雙擊放大 / 還原。
  - 面板開著時會暫時取代右側的資訊欄，關掉就恢復。

  ![成品面板：Ctrl+點擊遠端終端機裡的檔名，右側直接預覽](docs/artifacts-panel.png)

- **外觀**：按狀態列右下角的「Aa 外觀」或 `Alt+,` 打開設定面板，改了馬上套用、自動記住，按「全部還原預設」回到原樣。
  - **主題**：深色（預設）、淺色、跟隨 Windows。
  - **強調色**：按鈕、選取框等的顏色，有 8 種可選，也可以自訂。選「A」表示跟隨 agent-deck 自己的設定。
  - **介面字型**：預設 Inter，可改成微軟正黑體、Segoe UI 等，也可以輸入已安裝的字型名稱。
  - **等寬字型**：終端機、程式碼和路徑用的字型，例如 Cascadia Mono、Consolas。終端機裡中英文混排時，推薦另外安裝「更紗黑體 Sarasa Mono TC」，中文字會剛好佔兩格，排版較整齊。
  - **終端機**：字體大小（9–28）、行高、配色（Tokyo Night、One Dark、Dracula、Windows Terminal 的 Campbell、Solarized、GitHub Light…）、游標形狀。本機和遠端的終端機都會套用，tmux 也會自動配合新的行列數。
  - **Chat／預覽文字**：Chat 檢視和成品面板裡文字的大小。
  - **側欄的「待處理」分頁**（預設開啟）：側欄頂端有「全部｜待處理」兩頁。「全部」是 agent-deck 原本的列表；「待處理」只放有事的 session，已出現的積木會保留到你按下 bye（其他閒置的可切回「全部」找）。等你回覆的 session（本機和遠端）是黏土質感的膠囊，最早回完的在最底下，點一個就開啟它，看過之後仍會保留；按積木上的 bye 才會笑著跳走，有新的回覆時會再出現；回覆後開始執行時，積木會化成帶彗星尾巴的光點，沿隨機路徑飄到上方變成青綠色的「思考中」積木（可以直接點進去看，亮度緩慢閃爍，邊緣隨機一小段會像聲波頻譜一樣放射細線），完成後再落在已完成積木的上方。每個 session 的臉由名稱決定、固定不變，等越久越想睡；臉會跟著游標轉。一個畫面放不下時，上方顯示「↑ 還有 N 個」。可到「Aa 外觀」→「側欄」關閉整個分頁，或只關閉動畫與互動（系統設定「減少動畫」時自動關閉）。

  ![待處理分頁：上方是思考中的積木，下方是等你回覆的黏土膠囊](docs/pending-tab.png)
  - **看過的 session 不再亮黃燈**（預設開啟）：agent-deck 的網頁版不會記錄「已讀」，本機 session 回完話後就一直是黃燈。開啟後，視窗有焦點、停在某個 session 約 1.5 秒就算看過，燈改顯示成灰色（側邊欄、標題列、Fleet 的 WAITING／IDLE 數字）；它再次執行或有新的動靜，才會回到黃燈。只改顯示、不寫回 agent-deck，所以 agent-deck 自己的通知與 TUI 仍視為等待中。「有沒有新動靜」靠代理從 `agent-deck list --json` 讀 `last_activity_at`，讀不到時就不標為看過（維持黃燈）。遠端 session 也是同樣規則。可到「Aa 外觀」→「燈號」關閉。
  - **Alt+點 貼上行內程式碼**（預設開啟）：在終端機裡按住 `Alt` 點 Claude 回覆中用反引號標出的詞（函式名、檔名、指令，顯示成淺藍色），那個詞就會貼進輸入列，不會按 Enter，省去選取、複製、貼上。長路徑被換行切開時，會往上下相鄰的行接起來（最多各三行）。點到別的地方、或沒有符合的詞時，滑鼠照原本方式運作。這是靠顏色（256 色的 153 號）辨識的，換了 Claude Code 主題或版本更新後可能點不到；可到「Aa 外觀」→「終端機」關閉，或改顏色編號。狀態列上同色的用量數字不會被取。
  - **停用 Ctrl+Z**（預設開啟）：在終端機按 Ctrl+Z 會讓 Claude Code 暫停並退回 shell（出現「Run `fg`」），網頁終端機很難救回來，習慣按 Ctrl+Z 當「上一步」的人很容易誤觸。開啟時 Desktop 會直接吃掉這個按鍵並提示一次；要還原輸入請用 Ctrl+_。需要 Ctrl+Z 的程式（vim、shell 工作控制）請在這裡關閉。
  - **Ctrl+V 直接貼上文字**（預設開啟）：終端機裡按 Ctrl+V 會直接貼上剪貼簿的文字，約 15 毫秒。關閉的話，Ctrl+V 會原封不動送給 Claude Code，由它自己讀剪貼簿；在 WSL 裡那要多等約半秒，但可以貼圖片。開啟時如果剪貼簿裡是圖片，仍會交給它處理，所以圖片照樣貼得上。`Ctrl+Shift+V` 不受影響。
  - **整個視窗放大縮小**：用 Edge 本身的縮放，`Ctrl` + 滑鼠滾輪，或 `Ctrl` `+` / `Ctrl` `-` / `Ctrl` `0`，Edge 會記住。
  - agent-deck 本身的「密度」與「右側欄」設定，在面板底部有按鈕可以直接打開。

  ![外觀設定：淺色主題、玫瑰色強調色、微軟正黑體、GitHub Light 終端機配色](docs/appearance.png)

- **搜尋對話**：按 `Ctrl+Shift+F`，或點上方的 **Search**。輸入關鍵字後，會同時搜尋本機和每一台遠端 server（上方的小標籤會顯示每台的結果數，連不上的會標 ✕）。
  - 結果依「標題符合」優先、再依時間排序；`Enter` 跳到那個 session，`Shift+Enter` 跳過去並切到 Chat 檢視方便閱讀。
  - session 已經刪掉的對話會標「session 已不在」，點了會在成品面板打開它的工作目錄。
  - 英文詞、檔名、函式名、錯誤訊息用 agent-deck 的對話索引（需要開啟 recall，之前 Chat 檢視已經開過）。agent-deck 的索引是用空白分詞，中文詞常常查不到，所以只要關鍵字含中文，就會另外直接逐字比對 Claude Code / Codex 的對話紀錄檔。
  - 用空白隔開幾個詞時，要每個詞都出現的對話才算。對話紀錄非常多時，逐字比對最多看 25 秒，會標「結果可能不完整」，換個更特別的詞會更準。
  - 關掉搜尋視窗，所有機器上的搜尋就會停止。
  - 也可以在指令面板（`Alt+K`）輸入關鍵字，按 `Ctrl+Enter` 直接搜尋所有對話。

  ![搜尋對話：同時搜本機與遠端，中文逐字比對](docs/search.png)

- **訂閱用量**：狀態列右下角顯示 `Claude 5h 41% 7d 62% ｜ Codex 5h 72% 7d 36%`，70% 以上變黃、90% 以上變紅。點一下可以看每台機器的詳細資料與重置時間。
  - Claude 的數字來自 Claude Code 的狀態列：在跑 Claude Code 的那台機器（WSL 或 server）執行一次 `agent-deck hooks install` 就會開始記錄。
  - Codex 的數字直接讀取最近 7 天的 Codex 對話紀錄，不用設定。
  - 同一個帳號在好幾台機器上用時，狀態列顯示最新的那一筆；數字來自遠端時會標「@server 名稱」。兩台機器的數字差很多（通常是登入了不同帳號）時會出現 ⚠，滑過去看說明。不想顯示可以在「Aa 外觀」關掉。
- **表格複製**（agent 在終端機畫的框線表格好看，但複製出來是框線字元；直接要 Markdown 又很難讀）：
  - **終端機**：選取一段框線表格，旁邊會出現「複製成 Markdown 表格」和「複製到 Excel」。轉出來的 Markdown 會依中英文寬度補空白，貼到文件裡欄位也是對齊的。
  - **Chat 檢視**：每個表格右上角有「複製 Markdown」「複製到 Excel」，會保留 `程式碼`、**粗體**、連結與對齊方式。
  - **`Alt+M`**：把剪貼簿裡的表格（框線、ASCII 或 Markdown 都可以，從哪裡複製的都行）轉成對齊好的 Markdown。剪貼簿裡沒有新的表格時，改複製目前 session 對話裡最新的表格；幾秒內再按一次，換成更早的那個表格。
  - **CSV 檔**：在成品面板預覽時，底下有「複製 Markdown」「複製到 Excel」。
  - 要整份放進文件時，也可以直接請 agent 寫成 `.md` 檔，再用成品面板預覽、下載。
- **上方分頁**：Conductor、Watchers 在網頁版只有說明頁，預設隱藏；在「Aa 外觀」→「顯示的分頁」可以自己勾選要顯示哪些。
- **Chat 檢視用鍵盤讀**：按 `Alt+2`、點 Chat 按鈕或在對話上點一下之後，`↑` `↓` `PageUp` `PageDown` `Space` `j` `k` 都是捲動對話（不會跳到別的 session）。
- **指令面板**（`Alt+K`，終端機外也可以按 `Ctrl+K`）：除了 agent-deck 原本的項目，還多了「在所有對話中搜尋」、成品面板、外觀等 Desktop 功能，以及符合的**遠端 session**。agent-deck 那邊沒有符合的項目時，`↑` `↓` `Enter` 會選這些項目。

  ![指令面板：輸入 blender，可以直接搜尋所有對話或打開遠端 session](docs/palette.png)

<a id="快捷鍵盡量不用滑鼠"></a>
### ⌨️ 快捷鍵（盡量不用滑鼠）

在視窗裡按 **F1** 會顯示完整的快捷鍵表（含 agent-deck 本身的）。

![F1 快捷鍵一覽](docs/shortcuts.png)

| 按鍵 | 作用 |
|---|---|
| ``Alt+` ``（按住 Alt，`` ` `` 是 Tab 正上方那個鍵） | 叫出 session 切換清單；再按 `` ` `` 往下選，``Alt+Shift+` `` 往上選，**放開 Alt 就切換**。快速按一下就是回到上一個 session，和 Alt+Tab 一樣 |
| 切換清單開著時：`1`–`9` / `↑` `↓` / `Enter` / `Esc` | 直接選第幾個 / 移動 / 切換 / 取消 |
| `Alt+W` | 跳到下一個等你回覆的 session（本機和遠端都算），連按會依序輪過去 |
| `Alt+1` / `Alt+2` / `Alt+3` | 目前 session 切到 Terminal / Chat / 並排 |
| `Alt+K` | 指令面板（終端機裡也能用；終端機外 `Ctrl+K` 也可以） |
| `Ctrl+Shift+F` | 搜尋所有對話（本機＋遠端） |
| `Alt+M` | 把剪貼簿裡的表格轉成 Markdown；沒有的話複製目前對話最新的表格 |
| `F1` | 快捷鍵一覽 |
| `Esc` | 關閉最上層的面板或浮動視窗（一次一層）；都關了以後才會傳給終端機裡的 agent |
| `Alt+,` | 打開 / 關閉外觀設定 |
| `Shift+Enter`（終端機裡） | 換行，輸入多行訊息而不送出（本機、遠端都可以；`Ctrl+J` 效果相同） |
| `Ctrl+點擊` 終端機裡的檔名 | 在右側成品面板打開那個檔案或資料夾 |
| `Alt+O` | 打開成品面板（這個 session 提到的檔案）；面板已開時，第一次按把游標移到面板，再按一次關閉 |
| 面板裡：`↑` `↓` / `Enter` / `Backspace` / `Alt+↑` / `Esc` | 移動 / 開啟 / 返回 / 上一層資料夾 / 關閉並回到終端機 |
| 面板看圖片時：`←` `→` | 同資料夾的上一張 / 下一張 |

![Session 切換清單](docs/switcher.png)

- 切換清單的順序：目前的 session、最近用過的，接著是其他 session（等待回覆的排前面）。右邊會標出它在本機還是哪台 server。
- 切換後游標會直接停在終端機裡，可以馬上打字。
- Windows 保留了 Alt+Tab，所以改用正上方的 `` ` ``。這些快捷鍵在終端機裡也有效：``Alt+` ``、`Alt+W`、Alt+1/2/3、`Alt+O`、`Alt+K`、`F1` 不會傳給 agent。
- 遠端 session 的畫面用右上角「✕ 關閉」離開；Esc 會留給終端機裡的 agent。

系統匣圖示：

| 圖示 | 意思 |
|---|---|
| 灰藍色「A」 | 已連線，沒有等待中的 session |
| 橘色＋數字 | 有 N 個 session 等待你回覆 |
| 灰色「II」或灰色數字 | 通知已暫停 |
| 紅色「!」 | 連不上 WSL 或 agent-deck 出錯（右鍵看原因） |

右鍵選單：開啟 Agent Deck、等待中的 session、暫停通知、測試通知、啟用 Chat 檢視、登入時自動常駐、重新連線、編輯設定、重新啟動、開啟記錄檔、結束。

<a id="設定"></a>
## ⚙️ 設定

右鍵選「編輯設定…」，會用記事本開啟 `%LOCALAPPDATA%\AgentDeckDesktop\config.json`。存檔後右鍵選「重新啟動（套用設定）」。

| 欄位 | 預設 | 說明 |
|---|---|---|
| `Distro` | `""` | WSL 發行版名稱（用 `wsl -l -v` 查），空白 = 預設發行版 |
| `AgentDeckCommand` | `"agent-deck"` | WSL 內的指令或完整路徑，例如 `~/.local/bin/agent-deck` |
| `Profile` | `""` | agent-deck profile，等同 `agent-deck -p <name>` |
| `PollSeconds` | `3` | 每幾秒檢查一次 session 狀態 |
| `CooldownSeconds` | `5` | 同一個 session 兩次通知的最短間隔 |
| `IgnoreFrom` | `["starting"]` | 從這些狀態轉成 waiting 時不通知（剛建立的 session 就緒不算「完成」） |
| `WebUI` | `true` | `false` = 不開 Web 介面，只做通知 |
| `Port` | `8440` | 視窗使用的連接埠 |
| `AgentDeckPort` | `8441` | agent-deck web 本身的連接埠（只在內部使用） |
| `BrowserPath` | `""` | 空白 = 自動找 Edge；也可以填 `chrome.exe` 的完整路徑 |
| `OpenWindowOnStart` | `true` | 從開始功能表啟動時自動開視窗 |
| `WindowWidth` / `WindowHeight` | `1500` / `950` | 新視窗的大小 |

<a id="運作方式"></a>
## 🔧 運作方式

```
Edge App 視窗 ──► 127.0.0.1:8440  adk_proxy.py（WSL 內，注入「並排」等增強；遠端終端機、成品面板的讀檔）
                         │
                         ▼
                  127.0.0.1:8441  agent-deck web --no-tui（agent-deck 官方 Web 介面）

系統匣（PowerShell） ◄── wsl.exe ◄── desktop.sh：每 3 秒執行 agent-deck list --json，
                                     並負責啟動、監看 agent-deck web 與代理
```

- WSL 端的檔案放在 `~/.cache/agent-deck-desktop/`，每次啟動時由 Windows 端重新寫入，所以更新本工具只要覆蓋 Windows 這邊的資料夾。
- 只監聽 `127.0.0.1`，並用隨機 token 保護（存在 `%LOCALAPPDATA%\AgentDeckDesktop\web-token.txt`）。
- 代理只在網頁裡加上三個檔案（`appearance.js`、`desktop.js`、`desktop.css`），其他請求原封不動轉給 agent-deck。外觀設定存在這個視窗專用的瀏覽器設定檔裡。之後 agent-deck 改版，介面會跟著更新。
- Chat 檢視讀的是 agent 的對話紀錄（Claude Code / Codex 的 transcript），不是終端機畫面，所以表格會完整排版。
- 對話搜尋與用量也由代理執行：搜尋用 `agent-deck recall search`（遠端用 `agent-deck remote <名稱> recall search`），中文另外用 `grep` 逐字比對對話紀錄檔；用量用 `agent-deck usage --json` 加上 Codex 對話紀錄裡的額度資訊，每分鐘更新一次。
- agent-deck 的網頁有離線快取（service worker）。代理會在它的 `/sw.js` 前面加一小段，讓 Desktop 的即時資料（`/__adk/…`）一律直接向代理要，不進快取。
- 成品面板的檔案由代理讀取：本機 session 直接讀 WSL 的檔案；遠端 session 用 SSH 在那台 server 上讀（沿用 agent-deck 已經建立的 SSH 連線，不需要另外設定）。只有登入的 Agent Deck 視窗能讀（本機其他網站，例如 localhost 上的開發伺服器，也讀不到）；`.ssh`、`.aws`、`.gnupg` 等放金鑰的位置、私鑰檔、`.env`、Codex / gh / gcloud 的登入資料一律不開。HTML 報告在沙箱裡顯示，裡面的程式碼碰不到 Agent Deck 本身（代理只在裡面加一小段，把 Esc、F1、Alt+… 傳回視窗）。
- 視窗使用獨立的瀏覽器設定檔（`%LOCALAPPDATA%\AgentDeckDesktop\BrowserProfile`），不會影響你平常的 Edge。

<a id="疑難排解"></a>
## 🩺 疑難排解

> 點開對應的項目查看解法。

<details>
<summary><b>視窗沒開，或通知說「Web 介面無法使用」</b></summary>

- 右鍵選單第二行會寫原因
- 「agent-deck 版本太舊」：在 WSL 執行 `agent-deck update`，再右鍵選「重新連線」
- 「連接埠已被占用」：在設定檔改 `Port` / `AgentDeckPort`
- 其他錯誤：右鍵選「開啟記錄檔」查看；WSL 端的紀錄在 `~/.cache/agent-deck-desktop/run/web.log` 與 `proxy.log`

</details>

<details>
<summary><b>沒有「並排」按鈕</b></summary>

- WSL 沒有 python3：執行 `sudo apt install python3`，再右鍵選「重新連線」
- 右鍵選單第二行如果寫「無並排功能」，代表代理沒啟動，原因在記錄檔

</details>

<details>
<summary><b>Chat 顯示要開啟 recall 的訊息</b></summary>

- 右鍵選「啟用 Chat 檢視（recall）…」，完成後視窗會自動重新整理（沒有的話按 F5）

</details>

<details>
<summary><b>遠端 session 的 Chat 顯示要開啟 recall</b></summary>

- 本機和那台 server **兩邊**都要開 recall：系統匣右鍵 →「啟用 Chat 檢視（recall）…」→ 選【是】，會一併用 SSH 開啟所有遠端 server 的 recall，結果會逐台顯示
- 某台顯示失敗（例如 SSH 登入被拒）時，可以手動在那台 server 編輯 `~/.config/agent-deck/config.toml`，加入 `[recall]` 與 `enabled = true`
- 左側看不到 REMOTES：代表還沒設定 remote（`agent-deck remote add <名稱> user@host`），或 agent-deck 版本太舊

</details>

<details>
<summary><b>遠端終端機顯示「無法建立連線」</b></summary>

- 先在系統匣右鍵 →「重新整理 Agent Deck 視窗」，或在視窗按 F5，再試一次。登入資訊會在重新整理時更新。
- 確認在 WSL 能用 `agent-deck remote attach <server> <session>` 連上（需要能免密碼 SSH 登入）。WSL 端的紀錄在 `~/.cache/agent-deck-desktop/run/proxy.log`。

</details>

<details>
<summary><b>遠端終端機顯示「連線已結束」：Enter 重新連線有用嗎？</b></summary>

要看斷線的原因：

- **只是網路中斷、遠端 session 還在**：在終端機按 Enter，工具會重新連線，回到原本的畫面。
- **遠端 server 重新開機**：server 上原本的 tmux session 通常已經結束。按 Enter 只會重新連線，**不會自動重新啟動 session**，所以畫面會出現 `session ... is not running` 之類的錯誤。請按左側 REMOTES 裡該 server 標題列的 **「↻ 全部重啟」**，一次重啟那台 server 上的所有 session，再回到終端機按 Enter。

</details>

<details>
<summary><b>成品面板：Ctrl+點擊檔名沒反應</b></summary>

- 先確認滑過檔名時有出現底線；沒有底線代表那段文字不像路徑（例如中間有空格）。可以改按 `Alt+O` 從清單打開，或從「工作目錄」一路點進去
- 面板顯示「需要新版的背景程式」：系統匣右鍵 →「重新啟動」
- 遠端顯示「無法透過 SSH 讀取」：確認在 WSL 能免密碼 `ssh <那台 server>`，或 `agent-deck remote attach` 能連上
- 顯示「找不到」：相對路徑是以 session 的工作目錄為準。agent 如果 `cd` 到別的地方再輸出相對路徑，就會對不上，這時可以從「工作目錄」瀏覽

</details>

<details>
<summary><b>搜尋對話：某台 server 顯示 ✕</b></summary>

- 「recall 未開啟」：系統匣右鍵 →「啟用 Chat 檢視（recall）…」→ 選【是】，會一併開啟遠端 server 的 recall
- 「連不上」：確認在 WSL 能免密碼 `ssh` 到那台 server（滑過標籤可以看到詳細原因）
- 「agent-deck 版本太舊」：在 WSL 執行 `agent-deck remote update <名稱>`

</details>

<details>
<summary><b>狀態列的用量一直是「—」</b></summary>

- Claude：在跑 Claude Code 的機器上執行 `agent-deck hooks install`，再讓 Claude Code 跑一下（它更新狀態列時才會記錄）
- Codex：最近 7 天沒有 Codex 對話時沒有資料

</details>

<details>
<summary><b>用量的數字一直不變（按 ↻ 也一樣）</b></summary>

- v1.5.0 的問題：agent-deck 的離線快取把用量資料存起來，之後一直回舊的。更新到 v1.6.0 以上，打開視窗時會自動清掉舊的快取
- 更新後還是不變：按一下 F5；數字本身要等 Claude Code / Codex 有在用，才會更新

</details>

<details>
<summary><b>外觀：選了字型但看起來沒變</b></summary>

- 字型必須先安裝在 Windows 上（Cascadia 在 Windows 11 或 Windows Terminal 內建；更紗黑體、Noto Sans TC 要另外安裝）。沒有安裝的話，會改用 Consolas 或微軟正黑體
- 終端機改成淺色配色後，Claude Code 的文字如果太淡，可以在 Claude Code 裡輸入 `/config`，把 Theme 改成 Light

</details>

<details>
<summary><b>Chat 沒有內容</b></summary>

- Chat 只支援有對話紀錄的工具（Claude Code、Codex）；其他工具請用 Terminal

</details>

<details>
<summary><b>看不到通知</b></summary>

- Windows「設定 → 系統 → 通知」：確認 **Windows PowerShell** 的通知開著（通知會顯示為來自 Windows PowerShell）
- 關掉「專注模式 / 請勿打擾」；右鍵選「測試通知」確認

</details>

<details>
<summary><b>雙擊 .cmd 或開始功能表捷徑沒反應</b></summary>

- 公司電腦可能封鎖 PowerShell 腳本或 VBScript。可以在 PowerShell 視窗試試：
  `powershell -NoProfile -ExecutionPolicy Bypass -File .\AgentDeckDesktop.ps1`
- 還是不行，代表電腦有 AppLocker 等政策限制，需要請 IT 協助

</details>

<details>
<summary><b>結束程式後，視窗顯示斷線</b></summary>

- 正常現象：結束時會一併停止 WSL 端的 agent-deck web。再從開始功能表開啟即可

</details>

<details>
<summary><b>修改 .ps1 後中文變亂碼</b></summary>

- 請用「UTF-8 含 BOM」格式存檔

</details>

<a id="版本與更新"></a>
## 🔄 版本與更新

- **目前版本**：看資料夾裡的 `VERSION` 檔，或系統匣右鍵選單第一行，或 Agent Deck 視窗右下角的「desktop v…」。各版本的改動請看 [CHANGELOG.md](CHANGELOG.md)。
- **更新**：新 zip 解壓縮後**覆蓋**原資料夾，再雙擊 `Install.cmd`。開著的視窗會自動重新整理；如果右下角顯示黃色的「→ 新版本（按 F5）」，按 F5 即可。

<a id="移除"></a>
## 🗑️ 移除

雙擊 **Uninstall.cmd**：結束程式（WSL 端的 agent-deck web 會在幾秒內自動停止），並刪除捷徑。設定、記錄檔與瀏覽器資料留在 `%LOCALAPPDATA%\AgentDeckDesktop`，不需要可以自行刪除。agent-deck 本身與它的 session 都不受影響。

---

## 📄 授權

以 [MIT License](LICENSE) 釋出。本工具為非官方的第三方包裝，與 [agent-deck](https://github.com/asheshgoplani/agent-deck) 的作者無關。
