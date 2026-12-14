#!/usr/bin/env bash
#
# Remove everything deploy.sh created, and nothing else.
#
# Deliberately verbose about what it is about to delete and asks first: this
# touches a real AWS account.
set -euo pipefail

NAME="${KCAL_NAME:-kcal-vision-proxy}"
REGION="${AWS_REGION:-us-east-1}"
ROLE_NAME="$NAME-role"

echo "將移除（區域 $REGION）："
echo "  Lambda function      $NAME"
echo "  Function URL         $NAME"
echo "  IAM role + policy    $ROLE_NAME"
echo "  CloudWatch log group /aws/lambda/$NAME"
echo
printf '確定要刪除嗎？輸入 yes 繼續：'
read -r answer
[ "$answer" = "yes" ] || { echo "已取消。"; exit 0; }

gone() { echo "  $1 — 不存在，略過"; }

aws lambda delete-function-url-config --function-name "$NAME" --region "$REGION" 2>/dev/null \
  && echo "  Function URL 已刪除" || gone "Function URL"

aws lambda delete-function --function-name "$NAME" --region "$REGION" 2>/dev/null \
  && echo "  Lambda 已刪除" || gone "Lambda"

aws iam delete-role-policy --role-name "$ROLE_NAME" --policy-name "$NAME-policy" 2>/dev/null \
  && echo "  角色政策已刪除" || gone "角色政策"

aws iam delete-role --role-name "$ROLE_NAME" 2>/dev/null \
  && echo "  IAM 角色已刪除" || gone "IAM 角色"

aws logs delete-log-group --log-group-name "/aws/lambda/$NAME" --region "$REGION" 2>/dev/null \
  && echo "  Log group 已刪除" || gone "Log group"

echo
echo "完成。app 裡的端點與 token 設定要自己清掉（設定 → 雲端辨識 → 清除）。"
