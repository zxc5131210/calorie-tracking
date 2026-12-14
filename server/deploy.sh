#!/usr/bin/env bash
#
# Deploy the Kcal recognition proxy to YOUR AWS account.
#
# Creates exactly three things, all named with the same prefix so destroy.sh can
# remove them: an IAM role, a Lambda function, and a Function URL. No API
# Gateway, no S3 bucket, no CloudFormation stack.
#
# Run it again to update the code -- it is idempotent.
#
#   ./deploy.sh                       # first run, prints the token once
#   ./deploy.sh --rotate-token        # issue a new token, invalidating the old
#
set -euo pipefail

NAME="${KCAL_NAME:-kcal-vision-proxy}"
REGION="${AWS_REGION:-us-east-1}"
MODEL_ID="${KCAL_MODEL_ID:-}"
ORIGIN="${KCAL_ORIGIN:-https://zxc5131210.github.io}"
# Caps the blast radius if the token ever leaks: at most this many concurrent
# invocations, so a stolen token cannot run up a bill at speed.
CONCURRENCY="${KCAL_CONCURRENCY:-2}"
ROTATE=0
[ "${1:-}" = "--rotate-token" ] && ROTATE=1

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
die() { printf '\033[31m%s\033[0m\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------- preflight --
say "1. 檢查 AWS 憑證"
IDENTITY=$(aws sts get-caller-identity --output json 2>&1) \
  || die "AWS 憑證無效或已過期。先在終端機跑 'aws sso login'（或 aws configure）再回來。
$IDENTITY"
ACCOUNT=$(printf '%s' "$IDENTITY" | python3 -c 'import json,sys;print(json.load(sys.stdin)["Account"])')
ARN=$(printf '%s' "$IDENTITY" | python3 -c 'import json,sys;print(json.load(sys.stdin)["Arn"])')
echo "   帳號 $ACCOUNT"
echo "   身分 $ARN"
echo "   區域 $REGION"

say "2. 找一個這個帳號可用的視覺模型"
MODELS_FILE=$(mktemp)
aws bedrock list-foundation-models --region "$REGION" --output json >"$MODELS_FILE" 2>&1 \
  || die "無法列出 Bedrock 模型。這個帳號可能沒有 bedrock:ListFoundationModels 權限，或該區域沒有 Bedrock。
$(cat "$MODELS_FILE")"
PROFILES_FILE=$(mktemp)
aws bedrock list-inference-profiles --region "$REGION" --output json >"$PROFILES_FILE" 2>/dev/null || echo '{}' >"$PROFILES_FILE"

if [ -z "$MODEL_ID" ]; then
  # NOTE: the program comes from the heredoc, so the DATA has to arrive by argv.
  # Piping into `python3 -` while also using a heredoc silently loses the pipe,
  # because the heredoc is what stdin becomes.
  MODEL_ID=$(python3 - "$MODELS_FILE" "$PROFILES_FILE" <<'PY'
import json, sys

models = json.load(open(sys.argv[1]))["modelSummaries"]
try:
    profiles = {p["inferenceProfileId"]
                for p in json.load(open(sys.argv[2])).get("inferenceProfileSummaries", [])}
except Exception:
    profiles = set()

vision = [m for m in models
          if "IMAGE" in m.get("inputModalities", [])
          and "TEXT" in m.get("outputModalities", [])
          and m.get("modelLifecycle", {}).get("status") == "ACTIVE"]

def rank(m):
    i = m["modelId"]
    fam = (0 if ("anthropic.claude" in i and "sonnet" in i) else
           1 if ("anthropic.claude" in i and "haiku" in i) else
           2 if "anthropic.claude" in i else
           3 if "amazon.nova-pro" in i else
           4 if "amazon.nova" in i else 5)
    # Newer Claude releases are frequently on-demand-disabled and reachable only
    # through a cross-region inference profile, so prefer an id that has one.
    return (fam, 0 if f"us.{i}" in profiles else 1, i)

vision.sort(key=rank)
if not vision:
    print(""); raise SystemExit
best = vision[0]["modelId"]
print(f"us.{best}" if f"us.{best}" in profiles else best)
PY
  )
  [ -n "$MODEL_ID" ] || die "這個區域沒有任何支援圖片輸入的 Bedrock 模型。換一個區域（AWS_REGION=us-west-2 ./deploy.sh）或自己指定 KCAL_MODEL_ID。"
  echo "   自動選用 $MODEL_ID"
else
  echo "   指定使用 $MODEL_ID"
fi
rm -f "$MODELS_FILE" "$PROFILES_FILE"
echo "   注意：列得出來不等於開通了。若部署後回 403，到 Bedrock 主控台的 Model access 開通該模型。"

# --------------------------------------------------------------------- role --
ROLE_NAME="$NAME-role"
say "3. IAM 角色 $ROLE_NAME"
if aws iam get-role --role-name "$ROLE_NAME" >/dev/null 2>&1; then
  echo "   已存在，沿用"
else
  aws iam create-role --role-name "$ROLE_NAME" \
    --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}' \
    --description "Kcal vision proxy - invokes Bedrock only" >/dev/null
  echo "   已建立"
fi
# Least privilege: Bedrock invoke plus its own log group. Nothing else.
aws iam put-role-policy --role-name "$ROLE_NAME" --policy-name "$NAME-policy" \
  --policy-document "$(cat <<JSON
{"Version":"2012-10-17","Statement":[
 {"Effect":"Allow","Action":["bedrock:InvokeModel","bedrock:InvokeModelWithResponseStream","bedrock:Converse"],"Resource":"*"},
 {"Effect":"Allow","Action":["logs:CreateLogGroup","logs:CreateLogStream","logs:PutLogEvents"],"Resource":"arn:aws:logs:$REGION:$ACCOUNT:log-group:/aws/lambda/$NAME:*"}
]}
JSON
)"
echo "   權限已套用（只能呼叫 Bedrock 與寫自己的 log）"
ROLE_ARN="arn:aws:iam::$ACCOUNT:role/$ROLE_NAME"

# -------------------------------------------------------------------- token --
TOKEN=""
if [ "$ROTATE" = 1 ] || ! aws lambda get-function --function-name "$NAME" --region "$REGION" >/dev/null 2>&1; then
  TOKEN=$(python3 -c 'import secrets;print(secrets.token_urlsafe(32))')
fi

# ------------------------------------------------------------------ package --
say "4. 打包程式碼"
HERE="$(cd "$(dirname "$0")" && pwd)"
ZIP=$(mktemp -d)/function.zip
python3 - "$HERE/handler.py" "$ZIP" <<'PY'
import sys, zipfile
src, out = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
    z.write(src, 'handler.py')
print(f'   {out} ({__import__("os").path.getsize(out)} bytes)')
PY

# ------------------------------------------------------------------ deploy ---
say "5. Lambda $NAME"
if aws lambda get-function --function-name "$NAME" --region "$REGION" >/dev/null 2>&1; then
  aws lambda update-function-code --function-name "$NAME" --region "$REGION" \
    --zip-file "fileb://$ZIP" --no-cli-pager >/dev/null
  aws lambda wait function-updated --function-name "$NAME" --region "$REGION"
  ENV="Variables={MODEL_ID=$MODEL_ID,ALLOWED_ORIGIN=$ORIGIN,BEDROCK_REGION=$REGION"
  [ -n "$TOKEN" ] && ENV="$ENV,APP_TOKEN=$TOKEN"
  ENV="$ENV}"
  aws lambda update-function-configuration --function-name "$NAME" --region "$REGION" \
    --environment "$ENV" --timeout 60 --memory-size 512 --no-cli-pager >/dev/null
  aws lambda wait function-updated --function-name "$NAME" --region "$REGION"
  echo "   已更新"
else
  echo "   等待 IAM 角色生效…"
  sleep 12
  aws lambda create-function --function-name "$NAME" --region "$REGION" \
    --runtime python3.12 --handler handler.handler --role "$ROLE_ARN" \
    --zip-file "fileb://$ZIP" --timeout 60 --memory-size 512 \
    --environment "Variables={MODEL_ID=$MODEL_ID,APP_TOKEN=$TOKEN,ALLOWED_ORIGIN=$ORIGIN,BEDROCK_REGION=$REGION}" \
    --description "Kcal vision proxy" --no-cli-pager >/dev/null
  aws lambda wait function-active --function-name "$NAME" --region "$REGION"
  echo "   已建立"
fi
aws lambda put-function-concurrency --function-name "$NAME" --region "$REGION" \
  --reserved-concurrent-executions "$CONCURRENCY" --no-cli-pager >/dev/null
echo "   併發上限 $CONCURRENCY（限制 token 外流時的燒錢速度）"

# --------------------------------------------------------------- function url -
say "6. Function URL"
if aws lambda get-function-url-config --function-name "$NAME" --region "$REGION" >/dev/null 2>&1; then
  URL=$(aws lambda update-function-url-config --function-name "$NAME" --region "$REGION" \
    --auth-type NONE --cors "AllowOrigins=$ORIGIN,AllowMethods=POST,AllowHeaders=authorization,AllowHeaders=content-type,MaxAge=86400" \
    --query FunctionUrl --output text)
else
  URL=$(aws lambda create-function-url-config --function-name "$NAME" --region "$REGION" \
    --auth-type NONE --cors "AllowOrigins=$ORIGIN,AllowMethods=POST,AllowHeaders=authorization,AllowHeaders=content-type,MaxAge=86400" \
    --query FunctionUrl --output text)
  aws lambda add-permission --function-name "$NAME" --region "$REGION" \
    --statement-id FunctionURLAllowPublicAccess --action lambda:InvokeFunctionUrl \
    --principal '*' --function-url-auth-type NONE --no-cli-pager >/dev/null
fi
echo "   $URL"
echo "   AuthType 是 NONE，實際守門的是 handler 裡的 bearer token 比對。"
echo "   （改用 AWS_IAM 需要瀏覽器做 SigV4 簽章，那得再接 Cognito，不是這個規模該有的東西。）"

# ----------------------------------------------------------------- summary ---
say "完成"
cat <<EOF
  端點   $URL
  模型   $MODEL_ID
  區域   $REGION
  來源   $ORIGIN
EOF
if [ -n "$TOKEN" ]; then
  cat <<EOF

  這組 token 只會顯示這一次，沒有存進任何檔案也沒有進 git：

      $TOKEN

  貼進 app 的「設定 → 雲端辨識」。要換一組就跑 ./deploy.sh --rotate-token。
EOF
else
  echo "  token 未變更（要換用 ./deploy.sh --rotate-token）"
fi
cat <<'EOF'

  建議現在做一件事：到 AWS Billing 設一個預算警示。
  token 若外流，攻擊者能做的就是燒你的 Bedrock 額度，併發上限只壓速度不壓總量。

  要全部移除：./destroy.sh
EOF
