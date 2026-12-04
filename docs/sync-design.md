# 使用者層級設定跨裝置同步 — 設計規格 v2

CIM 內建的「同步」功能：把使用者層級的 Claude Code 設定（`~/.claude`）以**私有 git repo**
為傳輸層，在多台裝置間**雙向**同步；並以**profile（設定組）**區分「所有裝置共用」與
「僅部分裝置使用」（例：工作用設定只套用到公司桌電與公司筆電，不套用到家裡的電腦）。

本文件為實作的單一事實來源（single source of truth）。分階段實作，逐 stage commit。

> **v1 → v2**：v1（2026-07 實作 Stage 1–4）採「shared + 單一裝置 overlay」兩層模型與分開的推送 / 拉取。
> 2026-12 重新檢討後改為 v2，主要原因：
> 1. 兩層模型無法表達「部分裝置共用」（公司桌電 + 筆電），只能在每台裝置目錄各放一份，改一次要改多處。
> 2. 本機修改無法偵測（managed 清單只記路徑），雙向同步與衝突處理無從做起。
> 3. 依賴 git merge 處理衝突，push 被拒時本機 clone 會卡在分歧狀態。
> 4. `settings.json` 整檔同步，內含機器特定路徑（hook 指令寫死 `C:\Users\<名稱>`）。
> 5. 掃描會把 Claude 帳號同步的 `skills/synced/` 當成可推送單元，與官方機制互相干擾。
>
> v2 為重建，不相容 v1 repo 格式（v1 repo 由 CIM 引導重新初始化，見 §9）。

---

## 1. 目標與非目標

**目標**
- 在任一台裝置修改 / 新增設定（例：優化某個 skill、新增 skill），按一下「同步」即可帶到其他裝置；
  其他裝置按「同步」即取得。
- 以使用者自訂的 profile 分組：每個設定項目屬於一個 profile，每台裝置訂閱若干 profile。
- 全程安全：機密與機器特定檔案永不離開本機；覆寫 / 刪除本機檔案前一律備份；刪除需確認。

**非目標（v2）**
- 不同步 MCP 使用者層級設定（存於 `~/.claude.json`，混雜 token/trust）。
- 不同步 plugin 安裝狀態（`plugins/` 目錄）；`enabledPlugins` 鍵可隨 settings 同步，但不代為安裝。
- 不同步對話 / session 歷史（`~/.claude/projects/` 等）。
- 不同步 Claude 帳號層級同步下來的 skills（`skills/synced/`，由 Claude Code 自行管理）。
- 不自動同步：v2 只有手動「同步」按鈕（後續可加「開啟 CIM 時檢查並提示」，但不自動套用）。
- 不做內容端對端加密（以「私有 repo + 白名單」為安全邊界）。
- 不做單一裝置專屬層；需要時建立一個只有該裝置訂閱的 profile 即可。

---

## 2. Profile 模型

| | `common` | 自訂 profile（例：work、home） |
|---|---|---|
| 存在 | 內建，永遠存在 | 使用者自行新增 |
| 改名 / 刪除 | 不可 | 可改名；刪除僅限 profile 內已無任何項目 |
| 裝置訂閱 | 每台裝置**自動訂閱**、不可取消 | 每台裝置各自勾選，可訂閱多個 |

- 每個 profile 有不可變的 `id`（建立時產生，作為 repo 目錄名）與可自由修改的 `label`。
  改名只改 `label`，不搬動 repo 內任何檔案。`common` 的 id 固定為 `common`。
- **每個同步單元（§4）只屬於一個 profile。** 因此一台裝置即使同時訂閱多個 profile，
  也不會出現同名項目互相覆蓋，不需要覆寫順序。
- 某台裝置「生效」的設定 = 它訂閱的所有 profile（含 common）內的單元聯集。
- 範例：公司桌電、公司筆電訂閱 `common + work`；家裡各台訂閱 `common + home`。

**整檔單元的分組建議**：`CLAUDE.md` 是單一單元，只能整份屬於一個 profile。若需要「通用指示 + 工作專用指示」，
把工作專用的部分寫成 `~/.claude/rules/<name>.md` 並指派給 work profile。Claude Code 會自動載入使用者層級的
`rules/*.md`（無 `paths:` frontmatter 時於 session 啟動載入），不需要在 `CLAUDE.md` 中 import。
（來源：https://code.claude.com/docs/en/memory.md 的 User-level rules）

---

## 3. Repo 佈局

```
<private-repo>/
  cim-sync.json                 # manifest（§3.1）
  README.md
  profiles/
    common/
      CLAUDE.md
      settings.json             # 只含「指派給 common」的 settings 頂層鍵（§6）
      skills/<name>/…
      hooks/notify.ps1
    <workId>/
      settings.json
      skills/<name>/…
    <homeId>/
      …
```

**單元屬於哪個 profile，由「它在哪個 `profiles/<id>/` 底下」決定**，manifest 不重複記錄，
避免 manifest 與實際檔案不一致。若同一單元同時出現在兩個 profile（手動修改 repo 或極端競態），
視為錯誤並提示使用者擇一。

### 3.1 manifest：`cim-sync.json`

```json
{
  "schemaVersion": 2,
  "profiles": [
    { "id": "common", "label": "通用", "builtin": true },
    { "id": "p-k3x9", "label": "工作" }
  ],
  "devices": [
    { "id": "workDesktop", "label": "workDesktop", "profiles": ["p-k3x9"] }
  ],
  "ignored": ["settings.json#remoteControlAtStartup", "skills/scratch"]
}
```

- `devices[].profiles`：該裝置訂閱的自訂 profile（common 隱含，不列出）。只由該裝置自己修改。
- `ignored`：使用者明確標為「不同步」的單元路徑。全域生效（單元路徑在所有裝置上指同一個東西），
  之後掃描到不會再詢問。

---

## 4. 同步單元與白名單

「單元」是同步、比對、指派 profile 的最小粒度：

| 單元路徑 | 來源 | 類型 |
|---|---|---|
| `CLAUDE.md` | 整檔 | file |
| `keybindings.json` | 整檔 | file |
| `settings.json#<key>` | `settings.json` 的**每個頂層鍵** | key |
| `skills/<name>` | 目錄下每個子項目 | dir / file |
| `agents/<name>` | 同上 | dir / file |
| `commands/<name>` | 同上 | dir / file |
| `output-styles/<name>` | 同上 | dir / file |
| `rules/<name>` | 同上 | dir / file |
| `hooks/<name>` | 同上（hook 腳本檔；hook 定義在 `settings.json#hooks`） | dir / file |
| `themes/<name>` | 同上 | dir / file |
| `workflows/<name>` | 同上 | dir / file |

白名單以外一律不碰。

**排除清單**（即使在白名單目錄底下也不納入；並作為寫入前的硬性防呆）：
- 名稱以 `.` 開頭的項目（含 `skills/.trash`）。
- `skills/synced`：Claude 帳號層級同步的 skills。官方文件明示 Claude Code「只下載、從不上傳」，
  本機修改會被覆寫；`synced` 為保留名稱。可用 settings 的 `syncClaudeAiSkills` 開關控制。
  （來源：https://code.claude.com/docs/en/skills.md 的 Synced skills）
- `NEVER_SYNC`：`.credentials.json`、`settings.local.json`、`CLAUDE.local.md`、`projects/`、
  `history` / `history.jsonl`、`todos/`、`shell-snapshots/`、`statsig/`、`plugins/`。
  另 `~/.claude.json`（含 token/trust/MCP）位於 `.claude` 之外，掃描不會觸及。

---

## 5. 雙向同步演算法

### 5.1 本機同步狀態

每台裝置在 `userData/sync-state.json` 記錄每個單元「上次同步成功時的內容 hash」（基準 B）：

```json
{ "units": { "skills/release": "sha256:…", "settings.json#theme": "sha256:…" } }
```

hash 一律以 **repo 形式**計算（即已套用 §6.2 路徑範本化、settings 鍵以穩定排序序列化），
讓本機與 repo 可直接比對：
- 檔案：sha256(bytes)。
- 目錄：sha256(排序後每個檔案的「相對路徑 + bytes」)。
- settings 鍵：sha256(鍵值以穩定鍵序序列化的 JSON)。

### 5.2 三方比對

一次「同步」的流程：

1. **對齊遠端**：`git fetch` 後 `git reset --hard origin/<branch>` + `git clean -fd`。
   本機 clone 完全由 CIM 管理，不保留任何未推送狀態；**CIM 不做 git merge，也就不會有 git 衝突**。
   fetch 失敗（離線、認證）→ 中止並顯示 git 錯誤。
2. **計算**：對每個單元取 L（本機 hash，不存在為 ∅）、R（repo hash）、B（基準），
   以及它在 repo 中屬於哪個 profile。
3. **預覽**：列出所有動作，自動動作直接列出，需要決定的項目等使用者選擇。
4. **套用**（§5.3）。

**單元屬於本機訂閱的 profile 時：**

| 情況 | 判定 | 動作 |
|---|---|---|
| L = R | 已同步 | 無（更新 B = L） |
| B = ∅，L = ∅，R ≠ ∅ | 遠端新增 | 自動拉取 |
| B = ∅，L ≠ ∅，R ≠ ∅，L ≠ R | 兩邊各自新增同名 | **衝突** |
| L = B，R ≠ B，R ≠ ∅ | 遠端修改 | 自動拉取 |
| L ≠ B，R = B，L ≠ ∅ | 本機修改 | 自動推送 |
| L = B，R = ∅ | 遠端刪除 | **刪除確認**（刪本機 / 保留並重新推送） |
| L = ∅，R = B | 本機刪除 | **刪除確認**（從 repo 刪除 / 從 repo 還原到本機） |
| 其他（L ≠ B 且 R ≠ B 且 L ≠ R） | 兩邊都改了（含一邊刪、一邊改） | **衝突** |

**單元不屬於本機訂閱的 profile 時：**

| 情況 | 動作 |
|---|---|
| repo 中屬於其他 profile、本機有同名、B = ∅ | 標示「名稱已被 <profile> 使用」，不動作 |
| B ≠ ∅（曾經同步過，現在 profile 改了 / 本機取消訂閱 / 被移出 repo）且 L = B | **刪除確認**（刪本機 / 保留為本機項目） |
| 同上但 L ≠ B（本機有修改） | 同上，另標示「本機有修改」 |
| 在 `ignored` 中 | 略過 |
| 不在 repo、B = ∅、L ≠ ∅ | **新項目**：選擇 profile 或「不同步」（加入 `ignored`） |

衝突的選項：**保留本機**（推送覆蓋 repo）/ **保留遠端**（拉取覆蓋本機，先備份）。
v2 不做內容層級的自動合併。

### 5.3 套用與重試

1. 依決策把要拉取的單元寫入 `~/.claude`（覆寫 / 刪除前先備份，§7）。
2. 把要推送的單元寫入 repo 工作目錄 `profiles/<id>/…`；更新 manifest。
3. 有變更才 `git commit` + `git push`。
4. push 成功 → 更新 `sync-state.json` 的 B；記錄 `lastSyncAt`。
5. push 被拒（其他裝置剛推送）→ **不更新 B**，回到步驟 1 重新計算。因為 B 未更新：
   已寫入本機的拉取在下一輪判定為「L = R 已同步」；尚未推送成功的本機修改仍判定為「本機修改」。
   自動重試最多 3 次。重算時若使用者已做的某個決定與新判定不符（例如其他裝置剛推送了同名項目），
   立即中止且不寫入，要求使用者重新檢查；新出現但尚未決定的項目只會略過，下次再詢問。

此流程是**冪等**的：任何一步中斷，下次同步都能從實際狀態重新推導，不會卡死。

### 5.4 變更 profile 歸屬

在項目管理中把單元從 profile A 改到 B = 在 repo 中把檔案從 `profiles/A/` 移到 `profiles/B/`。
其他裝置同步時自然得到正確結果：訂閱 B 的裝置會拉到它；只訂閱 A 的裝置走「不屬於本機訂閱
profile 且 B ≠ ∅」→ 刪除確認。

---

## 6. `settings.json`

### 6.1 鍵級單元

- 每個頂層鍵是一個單元 `settings.json#<key>`，各自指派 profile 或不同步。
- repo 中 `profiles/<id>/settings.json` 只含指派給該 profile 的鍵。
- 拉取時只改寫對應的鍵，**保留本機其他鍵**（包含未同步的、被 ignored 的）與原本的鍵順序。
- 本機 `settings.json` 不是合法 JSON → 所有 settings 單元標為錯誤並略過，不覆寫。

### 6.2 路徑範本化

不同電腦的使用者名稱可能不同，`hooks` 等鍵中寫死的 `C:\Users\<名稱>` 會在其他電腦失效。

- **推送時**：settings 鍵值中的字串，若包含本機 home 路徑（不分大小寫；`\` 與 `/` 兩種寫法）
  → 替換為 `{{HOME}}`。
- **拉取時**：把 `{{HOME}}` 換回該機器的 home 路徑（沿用原本的分隔符號寫法）。
- 範圍僅限 settings 鍵值。其他檔案（腳本、CLAUDE.md）不做替換。

**為何不改用環境變數**：官方文件只記載 `${CLAUDE_PROJECT_DIR}`、`${CLAUDE_PLUGIN_ROOT}` 等佔位符，
沒有指向家目錄或 `~/.claude` 的可攜變數；`$HOME` / `~` 是否展開取決於執行 hook 的 shell
（Windows 上為 Git Bash，未安裝時為 PowerShell），且 exec 形式（有 `args`）完全不展開。
因此由 CIM 在同步時替換最可靠，不要求使用者改寫既有設定。
（來源：https://code.claude.com/docs/en/hooks.md 的 command / shell 欄位）

---

## 7. 安全與備份

- **白名單 + 排除清單**：機密（OAuth token）、`*.local`、session 歷史、帳號同步的 skills 永不進入 repo。
  寫入 repo 前再以排除清單做一次硬性檢查。
- **備份**：任何覆寫 / 刪除本機檔案前，把原內容複製到 `userData/sync-backups/<時間戳>/`；
  完成後 UI 顯示備份位置。
- **刪除一律需確認**，雙向皆然。
- Remote 必須為私有 repo；連線時 UI 提示使用者確認。
- 指派 settings 鍵時，對可能含機密的鍵（`env`、`apiKeyHelper` 等）顯示警告，由使用者自審。
- git 換行：CIM 的 clone 設定 `core.autocrlf=false`，確保寫入與讀回的 bytes 一致，hash 才穩定。

---

## 8. 傳輸層

- **系統 git**：以 `execFile` 陣列傳參執行使用者系統的 `git`（避免引號 / 注入），偵測不到時 UI 引導安裝。
- **Repo 提供方式**：使用者自建**空的私有 repo**，把 URL 貼進 CIM；CIM clone 並初始化骨架。
  CIM 不取得任何 GitHub token / OAuth，認證沿用系統 git 既有設定（Credential Manager / SSH key）。
- **本機 clone**：`userData/sync-repo`，完全由 CIM 管理（每次同步都 reset 對齊遠端）。
- **分支**：空 repo 沿用遠端預設分支名；非空 repo 用現有分支。
- **提交者身分**：repo-local 設定，缺少時補 `CIM <cim@localhost>`。

---

## 9. 連線與 v1 遷移

- **連線**：輸入 repo URL、裝置名稱 → clone → 依 manifest 狀態：
  - 空 repo / 無 manifest → 初始化 v2 骨架（`cim-sync.json` 含內建 common、README）。
  - `schemaVersion: 2` → 註冊本機裝置。
  - `schemaVersion: 1`（v1 格式）→ 提示「此 repo 為舊格式，需重新初始化（會清空 repo 內容，
    你本機的 ~/.claude 不受影響）」，使用者確認後以一個 commit 移除舊內容並寫入 v2 骨架。
- 連線後設定本機訂閱的 profile。
- **本機殘留**：v1 的 `userData/sync-managed.json` 已無用途，v2 啟動時移除。

---

## 10. 程式結構與測試

- **純邏輯與 Electron 分離**：掃描、hash、範本化、三方比對、套用等核心邏輯放在
  不 import `electron` 的模組，所有路徑（`~/.claude`、repo、state、備份）以參數注入。
  `src/main/sync.js` 只負責從 Electron 取得路徑並轉接 IPC。
- **測試**：以 Node 內建 `node:test` 撰寫（不新增套件）：
  - 單元測試：三方比對判定表（§5.2 每一列）、範本化、settings 鍵級讀寫。
  - 整合測試：以本機 bare repo 當 remote、兩個暫存目錄當兩台裝置，跑完整「A 修改 → A 同步 →
    B 同步拉到 / 兩邊同改產生衝突 / push 被拒後重試」流程。

---

## 11. 分階段實作與現況

| # | Stage | 狀態 |
|---|---|---|
| 1 | 設計文件 v2（本文件） | ✅ 完成 |
| 2 | Repo schema v2：連線 / 初始化 / v1 重新初始化、profile 管理（新增 / 改名 / 刪除）、裝置訂閱；移除 v1 推送 / 拉取 | ✅ 完成 |
| 3 | 單元模型：掃描（含排除清單）、hash、settings 鍵單元、路徑範本化；`node:test` 單元測試 | ✅ 完成 |
| 4 | 同步引擎（計算）：三方比對、預覽 UI（唯讀）；判定表單元測試 | ✅ 完成 |
| 5 | 同步引擎（套用）：寫入本機 / repo、備份、commit + push、被拒重試、state 更新；兩裝置整合測試 | ✅ 完成 |
| 6 | 決策 UI：新項目指派 profile / 不同步（含批次指派，首次同步時所有項目都是新項目）、衝突選擇、刪除確認 | ✅ 完成 |
| 7 | 項目管理：檢視所有單元與其 profile、改變歸屬、取消 / 恢復 ignored、機密鍵警告 | ✅ 完成 |
| 8 | 收尾：README、移除 v1 殘留、退役 `~/.claude/.git` 的指引 | ✅ 完成 |

---

## 12. 後續選項（未排入）

- 開啟 CIM 時於背景檢查，有變更時提示（不自動套用）。
- 衝突時提供兩邊內容的差異檢視 / 以編輯器開啟。
- release CI 加入 `npm test`。
- 同步 MCP 使用者層級設定、plugin 安裝狀態。

---

## 13. 相關檔案

- `src/main/sync.js` — Electron 轉接層（路徑、IPC 用的進入點）
- `src/main/sync/git.js` — git 執行、能力探測、push 被拒判定
- `src/main/sync/manifest.js` — manifest 讀寫與 profile / 裝置操作（純邏輯）
- `src/main/sync/repo.js` — 本機 clone 管理：對齊遠端、commit + push 與被拒重試、連線 / v1 重新初始化
- `src/main/sync/units.js` — 單元模型：白名單 / 排除清單掃描、內容 hash、settings 鍵級讀寫、`{{HOME}}` 範本化
- `src/main/sync/engine.js` — 三方比對：`classify`（單一單元判定表）與 `planSync`（整體計畫）
- `src/main/sync/state.js` — 本機同步狀態 `userData/sync-state.json`（每單元 `{ hash, profile }`）
- `src/main/sync/apply.js` — 套用同步：在 commitMutation 內重算計畫、驗證決策是否仍有效、寫入本機 / repo、成功後更新同步狀態
- `src/main/sync/manage.js` — 項目管理：列出 repo 內項目、搬移 profile、設為 / 取消不同步
- `test/*.test.js` — `npm test`（`node:test`）；`src/main/sync/` 內的 import 需寫明 `.js` 副檔名才能在 Node 直接載入
- `src/main/store.js` — `sync` 持久化 key（deviceId / remoteUrl / lastSyncAt）
- `src/main/ipc.js` — `sync:*` IPC handlers
- `src/preload/index.js` — `window.api.sync*`
- `src/renderer/src/pages/SyncPage.jsx` — 同步頁 UI
