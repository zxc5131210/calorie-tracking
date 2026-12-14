# 雲端辨識代理 — Cloudflare Worker

**請求與回應格式**是前端唯一依賴的介面（見 `assets/js/vision.js` 的 `analyzeRemote`），換後端只要維持這個格式就不用動前端。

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

### 0. 先確認 node 版本 ≥ 22

```bash
node -v
```

wrangler 從 4.88 起要求 **node ≥ 22**，而 `--device`（下一步要用，容器裡非它不可）在那之後才加入 —— **沒有任何版本同時支援 node 20 與 `--device`**，所以舊 node 無解，不是換個 wrangler 版本就能繞過。

這台機器已經用 mise 裝了 node 24，但互動 shell 預設走 nvm 的 node 20。這一輪只要：

```bash
export PATH="$HOME/.local/share/mise/shims:$PATH"
node -v        # 應顯示 v24.x
```

想永久生效就把 `eval "$(mise activate bash)"` 加進 `~/.bashrc`；或者走 nvm：`nvm install 22 && nvm use 22`。

### 1. 登入 — 一定要用 `@latest` 和 `--device`

```bash
cd server/cloudflare
npx wrangler@latest login --device
```

它會印出一組代碼和一個網址，你在**任何裝置**的瀏覽器開那個網址、輸入代碼即可。

兩個細節都是必要的，少一個就會失敗：

- **`--device`** 走 OAuth 2.0 Device Authorization Grant（RFC 8628）。預設流程會起一個 `localhost:8976` 的回呼伺服器並呼叫 `xdg-open` —— 在無桌面的容器裡 `xdg-open` 不存在，而且就算你在筆電開那個網址，回呼也是打到**容器的** localhost，你的瀏覽器碰不到。
- **`@latest`** 因為 `--device` 是較新版才有的。`npx wrangler` 可能從快取拿到舊版（實測拿到 4.86.0，只有 `--browser` / `--callback-host` / `--callback-port`）。

### 2. 設 secret

`secret put` 後面接的是**名稱**，值是在互動提示字元裡輸入的。`APP_TOKEN` 和
`GEMINI_API_KEY` 是 worker.js 讀的變數名（`env.APP_TOKEN`、`env.GEMINI_API_KEY`），
**要照字面打，不要替換成實際的值**：

```bash
# 先產一個長亂數，等一下貼到提示字元裡
python3 -c 'import secrets;print(secrets.token_urlsafe(32))'

npx wrangler@latest secret put APP_TOKEN
# ? Enter a secret value: ›   ← 剛才那串貼這裡

npx wrangler@latest secret put GEMINI_API_KEY     # 或 ANTHROPIC_API_KEY
# ? Enter a secret value: ›   ← 供應商的 API key 貼這裡
```

把 token 當成名稱傳進去（`secret put <那串亂數>`）會建出一個名字是亂數的 secret，
而 `APP_TOKEN` 仍然不存在 —— Worker 會對每個請求回 401。用 `secret list` 可以看
實際建了什麼，`secret delete <名稱>` 清掉建錯的。

兩個都設的話會優先用 Anthropic；要強制指定就在 `wrangler.toml` 設 `PROVIDER`。

secret 不會進 git，wrangler 存在 Cloudflare 那邊，**設好不需要重新 deploy**，立即生效。

### 3. 部署

```bash
npx wrangler@latest deploy
```

印出的網址像 `https://kcal-vision-proxy.<你的子網域>.workers.dev`。把它和 `APP_TOKEN` 貼進 app 的**設定 → 雲端辨識**，按「儲存並測試」。

#### workers.dev 子網域是帳號層級且全域唯一

第一次部署會要你註冊一個，之後**所有** Worker 都掛在 `<subdomain>.workers.dev` 底下，不好更改。短名早就被搶光（`ianwu`、`y`、`no` 實測都不可用），加一個組合字才過得了。

#### 新子網域的 TLS 憑證要等幾分鐘

部署成功後立刻連線會得到：

```
curl: (35) error:0A000410:SSL routines::sslv3 alert handshake failure
```

**這不是網路不通，也不是 Worker 壞掉。** DNS 解析成功、TCP 三毫秒就連上，卡的是 TLS —— Cloudflare 還在簽發這個新主機名的憑證。實測約 2.5 分鐘後好。看到 `curl: (35)` 就是等，不要去改設定。

#### 部署後要用 `secret list` 確認，不要看 deploy 的綁定表

```bash
npx wrangler@latest secret list
```

```json
[
  { "name": "APP_TOKEN",       "type": "secret_text" },
  { "name": "ANTHROPIC_API_KEY", "type": "secret_text" }
]
```

**`wrangler deploy` 印出的綁定表不可靠** —— 實測一個已經存在的 `ANTHROPIC_API_KEY` 並沒有出現在那張表裡，表上只有 `wrangler.toml` 宣告的 `[vars]`。拿它當檢查會得到假陰性。

`APP_TOKEN` 若不存在，Worker 會對**每一個**請求回 401，因為比對的對象是空字串 —— 而這跟「token 打錯」的症狀完全一樣，從回應分不出來。

secret 設好後**不需要重新 deploy**，立即生效。

### 不想用互動登入（CI 或純腳本）

改用 API token，完全不經過 OAuth：

```bash
export CLOUDFLARE_API_TOKEN=...     # dashboard → My Profile → API Tokens
export CLOUDFLARE_ACCOUNT_ID=...    # dashboard 側欄
npx wrangler@latest deploy
```

建 token 時用 **Edit Cloudflare Workers** 範本。這條路任何 wrangler 版本都可以。

### 供應商選哪個

| | 模型 | 成本 |
|---|---|---|
| **Gemini** | 自動挑最新的 flash | 有免費額度，個人用量通常不用付費 |
| **Anthropic** | 自動挑最新的 sonnet | 需要付費額度，辨識品質較好 |

**模型 id 不寫死。** Worker 會用它手上的 key 去問供應商現在有哪些模型（Anthropic 的
`/v1/models`、Gemini 的 `/v1beta/models`），挑偏好家族裡最新的一個，並在 isolate 記憶體裡
快取 —— 每次冷啟動只多一個請求。

原因是寫死會腐壞：`claude-sonnet-4-5` 在 2026-11-30 退役，金鑰明明正常，所有請求卻開始回
「model was not found」。供應商是唯一知道自己現在供應什麼的權威，而且問它不用錢。

若呼叫回來的錯誤訊息包含 retired / not found 這類字樣，Worker 會清掉快取、重新探索並**重試
一次** —— 部署期間發生的退役因此能自我修復。要強制指定就在 `wrangler.toml` 設 `MODEL`。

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
