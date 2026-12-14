# 雲端辨識代理 — Cloudflare Worker

與 `../handler.py`（AWS Lambda 版）**請求與回應格式完全相同**，所以前端一行都不用改，只要換端點網址。

## 為什麼是這個而不是 Lambda

Lambda 那條路在唯一可用的 AWS 帳號（`609826415497`，Jabil lab）上死了，而且是**兩層獨立的明示拒絕**：

```
lambda:CreateFunction   explicitDeny（permission set / SCP）
bedrock:InvokeModel     explicitDeny（org SCP p-1r57q7rf）
```

兩個都是公司範圍的刻意控制，沒有繞法。Worker 跑在你個人擁有的基礎設施上。

> 附帶一個教訓：`aws iam simulate-principal-policy` 回報 `bedrock:InvokeModel` 是 **allowed** —— 那是偽陽性，它不完整評估 SCP。實際呼叫 `converse` 才看到 explicit deny。**單一訊號不足以下結論。**

## 部署

需要兩樣東西：一個 Cloudflare 帳號（免費方案就夠），以及一把模型 API key。

```bash
cd server/cloudflare

# 1. 登入（會開瀏覽器）
npx wrangler login

# 2. 設三個 secret（不會進 git，wrangler 存在 Cloudflare 那邊）
#    APP_TOKEN 自己產一個長亂數：
python3 -c 'import secrets;print(secrets.token_urlsafe(32))'
npx wrangler secret put APP_TOKEN

npx wrangler secret put GEMINI_API_KEY        # 或 ANTHROPIC_API_KEY
# 兩個都設的話會優先用 Anthropic；要強制指定就在 wrangler.toml 設 PROVIDER

# 3. 部署
npx wrangler deploy
```

部署完會印出網址，像 `https://kcal-vision-proxy.<你的子網域>.workers.dev`。把它和 `APP_TOKEN` 貼進 app 的**設定 → 雲端辨識**，按「儲存並測試」。

### 供應商選哪個

| | 模型預設 | 成本 |
|---|---|---|
| **Gemini** | `gemini-2.5-flash` | 有免費額度，個人用量通常不用付費 |
| **Anthropic** | `claude-sonnet-4-5` | 需要付費額度，辨識品質較好 |

兩者的 adapter 都只有二十幾行，prompt、驗證與回應格式是共用的 —— **換供應商不會改變前端看到的東西**。

拿 key：Gemini 在 [aistudio.google.com](https://aistudio.google.com/apikey)，Anthropic 在 [console.anthropic.com](https://console.anthropic.com/settings/keys)。

## 安全性

- `ALLOWED_ORIGIN` 鎖在部署的站台（`wrangler.toml` 的 `[vars]`）。**不要改成 `*`** —— 那會讓任何網頁都能拿受害者的 token 去花你的 API 額度。
- token 比對是 constant-time。
- **供應商回 401/403 時，Worker 回 502 而不是 401** —— 否則 app 會告訴使用者「你的 token 不對」，但實際上錯的是伺服器端的 API key。這個行為有測試守著。
- API key 走標頭不走網址（Gemini 支援 `?key=`，但那會進 log）。
- token 外流的後果是燒你的模型額度。**去供應商後台設用量上限**，那是唯一壓得住總量的東西。Cloudflare 免費方案本身有每日 10 萬次請求的上限。

## 免費方案的限制

每天 10 萬次請求、每次 10 ms CPU。這個 Worker **不解碼 base64** —— 兩家 API 都直接吃 base64，而解一張 500 KB 的照片會是裡面唯一有機會超過 CPU 預算的動作。實際上幾乎所有時間都花在等供應商回應，那不計入 CPU。

## 它不做什麼

不算熱量、不算公克數。分量模型（容器容積 × 盛裝比例 × 盤裝係數 × 密度，對真實份量校準過）與 per-100g 營養表都留在前端。

模型只回答它擅長、而本機 SigLIP 最弱的事：**這盤有哪幾道菜、各裝在什麼容器、裝了幾分滿**。

讓語言模型回傳熱量等於把量測過的算術換成猜測。

`catalog` 對不上時留空，前端會**回報並排除該道菜**，不會硬掛到相近的列 —— 那一列的 per-100g 數字會被直接套上去。

## 測試

```bash
node test_worker.mjs        # 35 項，global fetch 被 mock，不會呼叫任何供應商
```

涵蓋：token 驗證（含長度不同的情況）、CORS preflight、輸入大小與格式、Gemini 與 Anthropic 兩條路徑的請求結構、從圍欄與夾雜文字中取回 JSON、模型亂填欄位時的夾取、以及「供應商 401 不可偽裝成使用者 token 錯誤」。

另外有一支本地執行器可以讓真實瀏覽器打真實 Worker 程式碼（只 mock 供應商），用來驗證 CORS 在瀏覽器端確實成立 —— 單元測試用合成的 `Request` 驗不到這件事。
