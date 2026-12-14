# Kcal — 飲控記帳

拍照 → 本機 AI 辨識食物 → 估算分量 → 算熱量，同時記帳。
純靜態網站，**所有推論與資料都留在瀏覽器裡**，照片不會上傳任何伺服器。

> 這是 v1 網頁版，之後要往 App 發展；資料層與推論層都刻意與 UI 分離，方便之後包 Capacitor / React Native WebView 或改接原生推論。

---

## 怎麼跑

靜態檔案，沒有 build step。

```bash
# 本機預覽（必須用 http，file:// 會因 module worker 與 CORS 失效）
python3 -m http.server 8777 --bind 127.0.0.1
# 開 http://127.0.0.1:8777
```

GitHub Pages：push 到 `main` 會由 `.github/workflows/pages.yml` 自動部署。
第一次需要在 **Settings → Pages → Build and deployment → Source** 選 **GitHub Actions**。

---

## 熱量是怎麼算出來的

這是整個專案最關鍵的設計取捨。小型的本機模型**不會**準確回答「這盤有幾公克、幾大卡」—— 它既不會量體積，也記不住營養成分表。所以模型不負責算數，只負責它真正擅長的視覺判斷：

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

* 容器容積表與密度：`assets/js/nutrition.js`（`CONTAINERS` / `FILLS`）
* 每 100 g 營養值：`data/foods.json`（564 項，台灣／中式／日式／韓式／東南亞／西式常見品項）
* 盤裝攤平係數 `plateFactor()` 依密度分三段，因為牛排會攤平、薯條會堆高

所以**拍照時讓碗盤邊緣完整入鏡**最重要 —— 容器是整個估算的比例尺。

### 為什麼辨識只比對其中一部分

SigLIP 零樣本是**每個候選標籤都要跑一次文字編碼**（影像編碼只跑一次），所以辨識成本與候選數成正比。564 項全比對會讓沒有 WebGPU、退回單執行緒 WASM 的裝置明顯變慢（GitHub Pages 送不出 COOP/COEP header，所以 WASM 無法多執行緒）。

預設只比對標了 `core` 的 136 項常見品項，其餘 428 項仍可透過搜尋手動選用。設定頁可切換成「完整資料庫」。

> 索引陷阱：prompt 清單由 `promptFoods()` 產生，模型分數也必須索引回同一份清單。`foods()` 會把使用者自訂品項**排在最前面**，若兩邊混用，每多一個自訂品項就會讓所有索引位移一格、導致模型指到錯的菜。

校準對照（與實際參考份量比對）：

| 品項 | 估算 | 實際參考 |
|---|---|---|
| 滿碗白飯 | 265 g / 345 kcal | ~250 g / 330 kcal |
| 小薯 | 70 g / 218 kcal | 71 g / 230 kcal |
| 排骨便當 | 480 g / 792 kcal | ~800 kcal |
| 10 顆水餃 | 220 g / 484 kcal | ~480 kcal |
| 大杯珍奶 | 630 g / 567 kcal | ~550 kcal |

---

## 模型

辨識有兩條路，可並存、隨時切換：

**本機（預設，離線可用）** — 見下表。照片與推論都留在瀏覽器裡。

**雲端（選配）** — `server/cloudflare/` 的 Worker 接 Gemini 或 Anthropic 的視覺模型（`server/` 下另有
等價的 AWS Lambda + Bedrock 版本，但在手上的 AWS 帳號被組織 SCP 擋死）。
辨識品質跳級（一次列出整桌的菜），但**照片會離開裝置**。金鑰留在 Lambda，前端只存一組
你自己輸入的 token。詳見 `server/README.md`。

兩條路都只讓模型回答「是什麼菜／什麼容器／幾分滿」，分量與熱量一律由本機的容器幾何與
`data/foods.json` 計算 —— 讓模型回傳熱量等於把量測過的算術換成猜測。

| 檔位 | 組成 | 下載量 | 說明 |
|---|---|---|---|
| 基礎 | `Xenova/siglip-base-patch16-224` | ~200 MB | 零樣本比對，必載。是評分模型，不可能吐壞格式，所以是永遠可用的底線 |
| 均衡（建議） | 基礎 + `onnx-community/FastVLM-0.5B-ONNX` | ~0.6 GB | Apple FastVLM，讀得出菜名細節 |
| 最佳 | 基礎 + `onnx-community/Qwen3-VL-2B-Instruct-ONNX` | ~1.8 GB | 中式菜色與混合餐點最準，需要 WebGPU 與約 3 GB 顯存 |

* 執行框架：[`@huggingface/transformers` v4](https://github.com/huggingface/transformers.js)（jsDelivr ESM，worker 內動態載入，v3.8.1 為 fallback）
* 有 WebGPU 走 WebGPU + `fp16`/`q4f16`，否則退回單執行緒 WASM（GitHub Pages 無法送 COOP/COEP header，所以 WASM 無法多執行緒，會明顯較慢）
* 模型權重由瀏覽器 Cache Storage 保存，下載一次之後離線可用
* VLM 只在「解析成功」時覆寫基礎引擎的判斷，任何失敗都會靜默退回基礎引擎並在畫面上註記

---

## 架構

```
index.html                  shell + 每個頁面的 <template>
assets/css/app.css          設計系統（CSS 變數，深色／淺色）
assets/js/
  app.js                    路由、狀態、所有畫面渲染
  db.js                     IndexedDB（entries / photos / kv）
  nutrition.js              食物表、容器幾何、分量與熱量計算、TDEE
  vision.js                 主執行緒 façade：引擎檔位、結果整形、模糊比對
  vision.worker.js          所有推論（SigLIP 零樣本 + 選配 VLM）
  charts.js                 無相依的 SVG 圖表
data/foods.json             營養資料庫
.github/workflows/pages.yml 部署 + JS/JSON 解析檢查
```

資料模型只有兩種紀錄，`meal` 可以同時帶金額，所以「吃了什麼」與「花了多少」是同一筆：

```js
{ id, type:'meal',    ts, title, items:[{foodId,name,grams,kcal,p,c,f}], kcal,p,c,f, amount, cat, note, source:'ai'|'manual' }
{ id, type:'expense', ts, title, amount, cat, note }
```

---

## 功能

* **今日**：熱量環、三大營養素進度、當日／當月花費對預算、近 14 日柱狀圖
* **拍照辨識**：拖放／選檔／直接開相機，辨識後可改品項、容器、比例、份數、直接拉公克數
* **紀錄**：依日分組、飲食／支出篩選、關鍵字搜尋
* **統計**：7／30／90 天熱量對目標、營養素熱量占比、支出分類、熱量來源排行
* **設定**：Mifflin-St Jeor BMR → TDEE → 目標熱量，蛋白質以體重計（減脂 2.0 g/kg）、脂肪 27%、其餘碳水；JSON 匯出入、清空資料、清除模型快取

---

## 已知限制

* 分量估算仰賴容器當比例尺。只拍食物特寫、或從正上方拍到看不出容器深度時誤差會變大。
* `data/foods.json` 的 564 項裡，標了 `core` 的 136 項是逐筆對照過的共識值；v2 新增的 428 項雖同樣以台灣食藥署食品成分資料庫與 USDA FoodData Central 為依據，但**沒有逐筆核對原表**，請當作良好估計而非查表值。台式複合料理、油炸與滷製品、乾貨，以及蓬鬆食物的 `dens`，是其中最不確定的部分 —— 這些本來就隨店家配方差異很大。全部通過 `kcal ≈ 4p+4c+9f` 的自動檢查。用於追蹤趨勢，不是臨床營養計算。
* 單次全圖辨識只取「最主要的一項」。多道菜要按「掃描多道菜」（重疊裁切逐區比對，單執行緒 WASM 約 4 秒），或改用雲端辨識。逐區掃描刻意保守去重：相鄰區域可能把同一道菜報兩次，按 ✕ 刪掉即可 —— 寧可多列，也不要漏掉一整道菜。
* 匯出的 JSON 不含照片（體積會失控）。
* 「背景下載」在**關掉分頁**之後撐不住 —— 瀏覽器會停掉 worker，web 平台沒有任何 API 能繼續背景抓檔。已下載完成的檔案會留在 Cache Storage，下次回來從那個檔案接續，是檔案層級的續傳而非位元組層級。
* iOS 在記憶體壓力下會回收分頁並重新載入，從系統相簿選完照片回來尤其容易觸發。無法阻止，但路由在 `location.hash`、選入的照片存在 IndexedDB 的 `pendingScan`，所以重載後會回到原本的頁面、照片還在。
