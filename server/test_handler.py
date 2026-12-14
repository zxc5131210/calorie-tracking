"""Unit-test the Lambda handler with boto3 stubbed, so no AWS call happens."""
import base64
import importlib
import json
import os
import sys
import types

# --- stub boto3 before the handler imports it -------------------------------
REPLY = {"text": '```json\n{"dishes":[{"name":"雞肉飯","catalog":"滷肉飯","container":"rice_bowl","fill":"full","servings":1,"note":"淋肉燥"},{"name":"燙青菜","catalog":"燙青菜","container":"small_plate","fill":"most","servings":1,"note":""},{"name":"貢丸湯","catalog":"清湯","container":"soup_bowl","fill":"half","servings":1,"note":""},{"name":"外星生物","catalog":"","container":"plate","fill":"half","servings":1,"note":""}]}\n```'}


class _Exc(Exception):
    pass


class FakeBedrock:
    class exceptions:
        AccessDeniedException = type("AccessDeniedException", (_Exc,), {})
        ThrottlingException = type("ThrottlingException", (_Exc,), {})

    def __init__(self):
        self.calls = []

    def converse(self, **kw):
        self.calls.append(kw)
        return {
            "output": {"message": {"content": [REPLY]}},
            "usage": {"inputTokens": 2100, "outputTokens": 180},
        }


fake = FakeBedrock()
boto3_stub = types.ModuleType("boto3")
boto3_stub.client = lambda *a, **k: fake
sys.modules["boto3"] = boto3_stub
botocore = types.ModuleType("botocore")
cfg = types.ModuleType("botocore.config")
cfg.Config = lambda **k: None
sys.modules["botocore"] = botocore
sys.modules["botocore.config"] = cfg

os.environ.update({
    "AWS_REGION": "us-east-1",
    "MODEL_ID": "anthropic.claude-sonnet-x",
    "APP_TOKEN": "secret-token",
    "ALLOWED_ORIGIN": "https://zxc5131210.github.io",
})
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
h = importlib.import_module("handler")

PNG = base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"0" * 64).decode()


def call(body, token="secret-token", method="POST", b64=False):
    ev = {
        "requestContext": {"http": {"method": method}},
        "headers": {"Authorization": f"Bearer {token}"} if token else {},
        "body": body if isinstance(body, str) else json.dumps(body),
        "isBase64Encoded": b64,
    }
    r = h.handler(ev, None)
    try:
        r["json"] = json.loads(r["body"]) if r["body"] else {}
    except Exception:
        r["json"] = {}
    return r


ok = 0
fail = 0


def check(name, cond, detail=""):
    global ok, fail
    if cond:
        ok += 1
        print(f"  ✓ {name}")
    else:
        fail += 1
        print(f"  ✗ {name}  {detail}")


print("=== 驗證 ===")
r = call({"image": PNG}, token=None)
check("沒有 token -> 401", r["statusCode"] == 401, r["json"])
r = call({"image": PNG}, token="wrong")
check("錯誤 token -> 401", r["statusCode"] == 401, r["json"])
r = call({}, method="OPTIONS")
check("OPTIONS -> 204 (CORS preflight)", r["statusCode"] == 204)
r = call({"image": PNG}, method="GET")
check("GET -> 405", r["statusCode"] == 405)

print("\n=== 輸入檢查 ===")
r = call({})
check("沒有照片 -> 400", r["statusCode"] == 400, r["json"])
r = call({"image": "這不是base64!!"})
check("壞掉的 base64 -> 400", r["statusCode"] == 400, r["json"])
big = base64.b64encode(b"0" * (5 * 1024 * 1024)).decode()
r = call({"image": big})
check("照片過大 -> 413", r["statusCode"] == 413, r["json"])

print("\n=== 正常路徑 ===")
r = call({"image": PNG, "catalog": ["滷肉飯", "燙青菜", "清湯"]})
check("回 200", r["statusCode"] == 200, r["json"])
d = r["json"].get("dishes", [])
check("從 ```json 圍欄中取出 JSON", len(d) == 4, f"取到 {len(d)} 道")
check("保留模型給的中文菜名", d and d[0]["name"] == "雞肉飯", d[:1])
check("保留 catalog 對應", d and d[0]["catalog"] == "滷肉飯")
check("container 在白名單內", all(x["container"] in h.CONTAINERS for x in d))
check("fill 在白名單內", all(x["fill"] in h.FILLS for x in d))
check("無法對應的菜 catalog 為空", d and d[3]["catalog"] == "", d[3:4])
check("回報 token 用量", r["json"]["usage"]["input"] == 2100)
check("CORS 標頭鎖定來源",
      r["headers"]["access-control-allow-origin"] == "https://zxc5131210.github.io")
check("回應不快取", r["headers"]["cache-control"] == "no-store")

print("\n=== 送給模型的內容 ===")
sent = fake.calls[-1]
check("system 要求不要回傳熱量", "Do NOT return calories" in sent["system"][0]["text"])
check("system 明確要求一道菜一筆", "FOUR entries" in sent["system"][0]["text"])
check("temperature 為 0", sent["inferenceConfig"]["temperature"] == 0)
blocks = sent["messages"][0]["content"]
check("有送出圖片 bytes", "image" in blocks[0])
check("有送出 catalog", any("CATALOG" in b.get("text", "") for b in blocks))

print("\n=== 模型吐出雜訊時 ===")
REPLY["text"] = "當然可以！這是結果：\n{\"dishes\":[{\"name\":\"白飯\",\"catalog\":\"白飯\",\"container\":\"rice_bowl\",\"fill\":\"full\",\"servings\":1}]}\n希望有幫助"
r = call({"image": PNG})
check("前後有多餘文字仍能解析", r["statusCode"] == 200 and len(r["json"]["dishes"]) == 1, r["json"])
REPLY["text"] = "我沒辦法處理這張圖"
r = call({"image": PNG})
check("完全沒有 JSON -> 502 且附原文", r["statusCode"] == 502 and "raw" in r["json"], r["json"])

print("\n=== 欄位被亂填時 ===")
REPLY["text"] = '{"dishes":[{"name":"X","catalog":"Y","container":"太空船","fill":"爆滿","servings":"很多"}]}'
r = call({"image": PNG})
d0 = r["json"]["dishes"][0]
check("非法 container 變成 null", d0["container"] is None, d0)
check("非法 fill 變成 null", d0["fill"] is None, d0)
check("非數字 servings 退回 1", d0["servings"] == 1.0, d0)
REPLY["text"] = '{"dishes":[{"name":"X","servings":9999}]}'
r = call({"image": PNG})
check("servings 上限夾到 20", r["json"]["dishes"][0]["servings"] == 20.0)

print(f"\n通過 {ok} 項，失敗 {fail} 項")
sys.exit(1 if fail else 0)
