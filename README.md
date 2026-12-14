# Kcal — 飲控記帳

拍照 → 模型辨識食物 → 估算分量 → 算熱量，同時記帳。
純靜態網站，打開 <https://zxc5131210.github.io/calorie-tracking/> 就能用，不用登入也不用設定。

> 這是 v1 網頁版，之後要往 App 發展；資料層與推論層都刻意與 UI 分離，方便之後包 Capacitor / React Native WebView 或改接原生推論。

---

## 照片會離開這台裝置

這點先講清楚，因為它跟 v1 相反。

辨識由 `server/cloudflare/` 的 Cloudflare Worker 代理到遠端視覺模型，**照片會上傳到那個端點**。
除此之外的東西都還在本機：所有飲食與記帳紀錄、分量計算、熱量查表，都只存在瀏覽器的
IndexedDB，沒有帳號、沒有同步、沒有後端資料庫。

之前的版本在裝置上跑 SigLIP，照片完全不離開瀏覽器。那條路拿掉了，原因見下一節。

---

## 怎麼跑

靜態檔案，沒有 build step。

```bash
# 本機預覽（必須用 http，file:// 會因 module 與 CORS 失效）
python3 -m http.server 8777 --bind 127.0.0.1
# 開 http://127.0.0.1:8777
```

本機跑的時候 `assets/js/cloud-config.js` 裡還是佔位符，所以沒有內建 token，
要自己在設定頁填端點與 token。另外 Worker 的 `ALLOWED_ORIGIN` 鎖在 Pages 網域，
本機來源會被 CORS 擋掉 —— 要本機測辨識就得暫時改掉那個變數。

GitHub Pages：push 到 `main` 會由 `.github/workflows/pages.yml` 自動部署。
需要設一個 repository secret **`KCAL_APP_TOKEN`**，值與 Worker 的 `APP_TOKEN` 相同；
沒設的話 workflow 會直接失敗並說明原因，而不是部署出一個按了沒反應的網站。

---

## 紀錄存在哪裡、誰看得到

兩種模式，由 `assets/js/firebase-config.js` 決定：

| | 紀錄 | 照片 | 多裝置 |
|---|---|---|---|
| 佔位符未填（預設） | 這台裝置的 IndexedDB | 這台裝置 | 否 |
| 填入 Firebase 專案 | Firestore，依名稱分帳 | **仍在這台裝置** | 是 |

### 「用名稱登入」不是登入

這點必須講白，因為它看起來像帳號系統：**沒有密碼，所以沒有認證。** 任何人打開這個公開網站、
輸入任何名稱，就能讀取、修改、刪除那個名稱底下的全部紀錄。`server/firestore.rules` 也不假裝
擋得住 —— 它只限制寫入必須長得像這個 app 的資料，免得有人拿這個 Firestore 當免費雲端硬碟。
**那是在保護帳單，不是保護內容。**

這是刻意的取捨：目的是「一家人各自分開記錄」，不是隱私。真要隱私，最小的改法是 Firebase
Anonymous Auth 加上每個帳號一個 owner uid —— 代價是換裝置就拿不到舊紀錄，而那正是用名稱登入
要換來的東西。

### 照片為什麼不同步

Firestore 單筆文件上限 1 MiB，縮圖後的餐點照片比這個大，要同步就得再開 Firebase Storage：
另一個服務、另一套規則、另一筆帳單。匯出的 JSON 本來就不含照片，所以沒有任何既有功能因此失去
東西 —— 但從別台裝置同步過來的紀錄在這裡沒有照片，`getPhoto()` 會回 null 而不是假裝有。

### 衝突處理

每筆紀錄帶 `updatedAt`，**後寫的贏**。兩台裝置同時改同一筆，晚寫的留下、早寫的消失。
這是真實的限制而不是「沒有衝突」—— 對一份餐點紀錄是對的取捨，對需要對帳的東西就不是。

### 設定步驟

Firebase 的 web config（`apiKey` 那些）**設計上就是公開的**，是識別碼不是密鑰，所以直接 commit，
不像辨識服務的 token 需要建置時注入。

1. <https://console.firebase.google.com> 建專案
2. 開 **Firestore Database**，選 production mode
3. **Rules** 分頁貼上 `server/firestore.rules` 的內容，Publish
4. 專案設定 → 一般 → 新增 Web app，把 config 填進 `assets/js/firebase-config.js`
5. push 到 `main`

第 3 步沒做的話，production mode 的預設規則會擋掉所有讀寫，app 會在選名稱那一步就失敗。

---

## 熱量是怎麼算出來的

這是整個專案最關鍵的設計取捨，而且換成遠端模型之後**完全沒有改**。模型不負責算數，只負責它真正擅長的視覺判斷：

```
模型只回答 3 件事          本機計算                     查表
┌──────────────────┐   ┌───────────────────────┐   ┌──────────────┐
│ 1. 這是什麼食物   │   │ grams =               │   │ kcal =       │
│ 2. 裝在什麼容器   │ → │   容器容積 (ml)       │ → │   grams/100  │
│ 3. 裝了幾分滿     │   │   × 盛裝比例          │   │   × 該食物的 │
└──────────────────┘   │   × 盤裝攤平係數      │   │     kcal/100g│
                       │   × 食物密度 (g/ml)   │   └──────────────┘
                       │   × 份數              │
                       └───────────────────────┘
```

讓模型直接回傳熱量，等於把量測過的算術換成猜測。它連自己看到幾公克都不知道，
更不會記得營養成分表 —— 容器幾何至少是可以校準、可以複查的。

* 容器容積表與密度：`assets/js/nutrition.js`（`CONTAINERS` / `FILLS`）
* 每 100 g 營養值：`data/foods.json`（564 項，台灣／中式／日式／韓式／東南亞／西式常見品項）
* 盤裝攤平係數 `plateFactor()` 依密度分三段，因為牛排會攤平、薯條會堆高

所以**拍照時讓碗盤邊緣完整入鏡**最重要 —— 容器是整個估算的比例尺。

辨識結果回來的每一道菜都必須對應到 `data/foods.json` 的某一列，因為營養值是從那裡來的。
對不到的菜會**列出來告訴你**，而不是硬塞給最接近的那一列 —— 後者會把錯的營養值算進當天總和。

校準對照（與實際參考份量比對）：

| 品項 | 估算 | 實際參考 |
|---|---|---|
| 滿碗白飯 | 265 g / 345 kcal | ~250 g / 330 kcal |
| 小薯 | 70 g / 218 kcal | 71 g / 230 kcal |
| 排骨便當 | 480 g / 792 kcal | ~800 kcal |
| 10 顆水餃 | 220 g / 484 kcal | ~480 kcal |
| 大杯珍奶 | 630 g / 567 kcal | ~550 kcal |

---

## 為什麼把本機模型整個拿掉

本機跑的是 SigLIP 零樣本比對，它能用，但在真實的一盤飯前面不夠用：

* **一張照片只能給一個答案。** 四菜一湯的托盤，它的最佳解是「其他／綜合餐點」—— 正確，但沒有用。
* **逐區掃描是繞過去而不是解決。** 3×3 重疊裁切要跑九次影像編碼，單執行緒 WASM 約 4 秒，
  而且相鄰區塊會把同一道菜報兩次；去重規則只要能合併「泡菜＋醃菜」，就一定也會把飯碗和雞肉盤合併。
* **品項常有系統性偏差。** 炒高麗菜被讀成泡菜，正確答案通常排在第二、三名。
* **200 MB 權重要先下載**，而 iOS 在記憶體壓力下會在建立推論 session 的瞬間回收分頁，不留任何錯誤訊息。

遠端模型一次呼叫就把整桌列出來。代價是照片要離開裝置、要有網路、而且每次呼叫都花錢 —— 這是
刻意用隱私與離線能力換辨識品質。被刪掉的程式碼（`vision.worker.js`、引擎檔位 UI、
下載進度、崩潰迴圈防護、自我檢測）都在 git 歷史裡，v1 的 tag 仍可取回。

---

## 辨識服務

`server/cloudflare/` 是一個 Cloudflare Worker，前端只跟它說話，金鑰留在 Worker。

* 兩家供應商（Anthropic / Gemini），依哪一個 secret 存在自動選用
* **模型 id 不寫死** —— 向供應商查詢現有模型並挑最新的，因為寫死會腐壞（`claude-sonnet-4-5` 在 2026-11-30 退役）
* 模型拒絕的調校參數會自動卸除並記住
* **每日請求上限**（預設 200 次／日，存在 KV）

曾經有一份等價的 AWS Lambda + Bedrock 實作，已經刪掉 —— 它在手上唯一的 AWS 帳號被組織 SCP
`p-1r57q7rf` 擋死（`bedrock:InvokeModel` 是明確 deny），留著只是讓人以為有第二條路可走。
程式碼在 git 歷史裡，真的要的話取得回來。

### token 不是安全機制，要知道它擋不住什麼

前端的 token 由 `.github/workflows/pages.yml` 在建置時從 `KCAL_APP_TOKEN` secret 注入，
**不進 git**。這個 repo 是公開的，commit 進去的密鑰會永久可讀、換掉也還在，而且會被掃公開 repo 的爬蟲撈走。

但要誠實說清楚它達成了什麼：

* ✅ token 不進 git 歷史，換 token 只要改 secret 重跑 workflow，不用 commit
* ❌ **token 仍然在發布出去的 JS 裡**，任何人打開 devtools 就看得到
* ❌ `ALLOWED_ORIGIN` 幫不上忙 —— CORS 只約束「別的網頁的 JavaScript」，擋不住 curl

所以真正限制損失的是 **Worker 的每日上限**加上**供應商後台的花費上限**，不是 token。
把 token 當成減速丘，不要當成門鎖。

---

## 架構

```
index.html                  shell + 每個頁面的 <template>
assets/css/app.css          設計系統（CSS 變數，深色／淺色）
assets/js/
  app.js                    路由、狀態、所有畫面渲染
  db.js                     紀錄存取：Firestore 或 IndexedDB，介面相同
  firebase-config.js        Firebase 專案設定（公開識別碼，直接 commit）
  nutrition.js              食物表、容器幾何、分量與熱量計算、TDEE
  vision.js                 呼叫辨識服務、把結果對回食物表
  cloud-config.js           端點（寫死）與 token（建置時注入）
  charts.js                 無相依的 SVG 圖表
data/foods.json             營養資料庫
server/cloudflare/          Worker：金鑰保管、模型選擇、每日上限
server/firestore.rules      Firestore 規則（限制資料形狀，不限制誰能存取）
.github/workflows/pages.yml 部署 + JS/JSON 解析檢查 + token 注入
```

資料模型只有兩種紀錄，`meal` 可以同時帶金額，所以「吃了什麼」與「花了多少」是同一筆：

```js
{ id, type:'meal',    ts, title, items:[{foodId,name,grams,kcal,p,c,f}], kcal,p,c,f, amount, cat, note, source:'ai'|'manual' }
{ id, type:'expense', ts, title, amount, cat, note }
```

---

## 功能

* **今日**：熱量環、三大營養素進度、當日／當月花費對預算、近 14 日柱狀圖
* **拍照辨識**：拖放／選檔／直接開相機，一次列出整桌的菜，辨識後可改品項、容器、比例、份數、直接拉公克數
* **紀錄**：依日分組、飲食／支出篩選、關鍵字搜尋
* **統計**：7／30／90 天熱量對目標、營養素熱量占比、支出分類、熱量來源排行
* **設定**：Mifflin-St Jeor BMR → TDEE → 目標熱量，蛋白質以體重計（減脂 2.0 g/kg）、脂肪 27%、其餘碳水；JSON 匯出入、清空資料

---

## 已知限制

* **要網路。** 辨識在遠端，離線就只能手動輸入。本機推論的後備已經移除。
* **每次辨識都花錢**，而且每日上限到了就停到隔天 UTC 00:00。
* 分量估算仰賴容器當比例尺。只拍食物特寫、或從正上方拍到看不出容器深度時誤差會變大。
* `data/foods.json` 的 564 項裡，標了 `core` 的 136 項是逐筆對照過的共識值；v2 新增的 428 項雖同樣以台灣食藥署食品成分資料庫與 USDA FoodData Central 為依據，但**沒有逐筆核對原表**，請當作良好估計而非查表值。台式複合料理、油炸與滷製品、乾貨，以及蓬鬆食物的 `dens`，是其中最不確定的部分 —— 這些本來就隨店家配方差異很大。全部通過 `kcal ≈ 4p+4c+9f` 的自動檢查。用於追蹤趨勢，不是臨床營養計算。
* 每日上限用 KV 計數，而 KV 是最終一致的，所以同時進來的請求可能都被放行，實際次數會略為超過上限。要精確需要 Durable Object（付費方案），而這裡不值得。
* 匯出的 JSON 不含照片（體積會失控）。
* iOS 在記憶體壓力下會回收分頁並重新載入，從系統相簿選完照片回來尤其容易觸發。無法阻止，但路由在 `location.hash`、選入的照片存在 IndexedDB 的 `pendingScan`，所以重載後會回到原本的頁面、照片還在。
