# 雲端辨識代理

把食物辨識從瀏覽器內的 SigLIP 換成雲端視覺模型。**兩個實作，請求與回應格式相同，前端不用改任何東西。**

| 路線 | 位置 | 狀態 |
|---|---|---|
| **`cloudflare/`** | Cloudflare Worker + Gemini 或 Anthropic | **建議用這個** |
| `handler.py` + `deploy.sh` | AWS Lambda + Bedrock | 在手上的 AWS 帳號被組織政策擋死 |

## AWS 那條路為什麼不能用

在 `609826415497`（Jabil lab 帳號）實測，**兩層獨立的明示拒絕**：

```
lambda:CreateFunction   explicitDeny（permission set / SCP）
bedrock:InvokeModel     explicitDeny（org SCP p-1r57q7rf）
```

兩個都是公司範圍的刻意控制，沒有繞法，就算有也不該繞。`deploy.sh` 本身是好的 —— 在一個權限正常的帳號（例如個人帳號）上 `AWS_PROFILE=<名稱> ./deploy.sh` 可以直接跑。

> `aws iam simulate-principal-policy` 一度回報 `bedrock:InvokeModel` 是 **allowed**，那是偽陽性：它不完整評估 SCP。實際呼叫才看到真相。

---

## AWS Lambda 版（`deploy.sh`）

部署在**你自己的 AWS 帳號**。

## 為什麼需要後端

這個 app 是 GitHub Pages 上的靜態站，沒有自己的伺服器，前端持有的一切都是公開的 —— 任何人打開網頁都能從 JS 讀出金鑰。所以模型憑證不能放在頁面裡。

這個 Lambda 持有唯一的憑證（它自己的 IAM 角色，只能呼叫 Bedrock），頁面持有一組只有你會輸入的 bearer token。

## 它不做什麼

**不算熱量，也不算公克數。** app 的分量模型 —— 容器容積 × 盛裝比例 × 盤裝係數 × 食物密度 —— 是對真實份量校準過的，連同 per-100g 營養表都留在前端。

模型只被問它真正擅長、而本機 SigLIP 最弱的事：**這盤裡有哪幾道菜、裝在什麼容器、裝了幾分滿**。

讓語言模型回傳熱量，等於把量測過的算術換成一個猜測 —— 那正是整個設計要避免的事。

## 部署

```bash
cd server
aws sso login          # 或 aws configure；憑證過期時 deploy.sh 會明確告訴你
./deploy.sh
```

會建立**三樣東西**，全部用同一個前綴命名：

| 資源 | 名稱 | 用途 |
|---|---|---|
| IAM role | `kcal-vision-proxy-role` | 只能 `bedrock:InvokeModel` 與寫自己的 log |
| Lambda | `kcal-vision-proxy` | python3.12、512 MB、60 秒、併發上限 2 |
| Function URL | 同上 | `AuthType: NONE`，實際守門的是 handler 裡的 token 比對 |

沒有 API Gateway、沒有 S3、沒有 CloudFormation stack。重跑就是更新程式碼，冪等。

腳本會自動挑一個該區域可用的視覺模型（優先 Claude Sonnet），並印出端點與 token。**token 只顯示那一次**，沒有寫進任何檔案也不會進 git。

```bash
./deploy.sh --rotate-token    # 換一組 token，舊的立即失效
./destroy.sh                  # 全部移除（會先問 yes）
```

### 環境變數

| 變數 | 預設 | 說明 |
|---|---|---|
| `AWS_REGION` | `us-east-1` | 換區域找模型 |
| `KCAL_MODEL_ID` | 自動挑選 | 指定 Bedrock model id |
| `KCAL_ORIGIN` | `https://zxc5131210.github.io` | CORS 允許的來源 |
| `KCAL_CONCURRENCY` | `2` | Lambda 保留併發 |
| `KCAL_NAME` | `kcal-vision-proxy` | 資源名稱前綴 |

## 安全性，講清楚

- **Function URL 是 `AuthType: NONE`。** 改成 `AWS_IAM` 需要瀏覽器做 SigV4 簽章，那得再接 Cognito —— 以這個規模不值得。實際的門是 handler 裡對 bearer token 的 constant-time 比對。
- **token 外流的後果是燒你的 Bedrock 額度。** 併發上限 2 只壓速度、不壓總量。**請去 AWS Billing 設一個預算警示**，這是唯一能壓總量的東西。
- token 存在你裝置的瀏覽器 IndexedDB 裡，不進 git、不在公開網站的程式碼中。
- `handler.py` 本身沒有任何機密，被發布到公開網站也無所謂（Pages 會上傳整個 repo）。

## 隱私的退讓

啟用雲端辨識之後，**照片會離開裝置**，送到你自己的 AWS 處理。這與 README 原本「照片不會上傳任何伺服器」的保證相衝突 —— 所以它是可切換的：本機引擎永遠可用，雲端是加上去的選項，不是取代。

## 回應格式

```json
{
  "dishes": [
    {"name":"雞肉飯","catalog":"滷肉飯","container":"rice_bowl",
     "fill":"full","servings":1,"note":"淋肉燥"}
  ],
  "model": "anthropic.claude-...", "ms": 2410,
  "usage": {"input": 2100, "output": 180}
}
```

`catalog` 是從前端送去的 564 個品項名裡挑最接近的一個，前端再用它對回 `foods.json` 取營養值。**對不上就留空** —— 硬套相近品項會把錯的 per-100g 數字算進去，寧可不列並在畫面上說明。

## 測試

```bash
python3 test_handler.py     # 28 項，boto3 被樁掉，不會呼叫 AWS
```

涵蓋：token 驗證、CORS preflight、輸入大小與格式、從 ```` ```json ```` 圍欄與夾雜文字中取出 JSON、模型亂填欄位時的夾取與退回、以及送給模型的 system prompt 確實禁止回傳熱量。
