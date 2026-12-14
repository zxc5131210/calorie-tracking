"""
Kcal remote recognition proxy.

Why this exists
---------------
The app is a static site on GitHub Pages, so it has no server of its own and
anything it holds is public. A model API key cannot live in the page. This
Lambda holds the only credential (its own IAM role, which can call Bedrock and
nothing else) and the page holds a bearer token that only its owner ever types
in.

What it does NOT do
-------------------
It does not compute calories or grams. The app's portion model -- container
volume x fill ratio x plate factor x food density -- is calibrated against real
servings and stays on the client, as does the per-100 g table. The model is
asked only for the thing it is actually good at and the local SigLIP engine is
bad at: naming each distinct dish on the plate, and judging what it is served in
and how full that is.

Returning calories from a language model would replace measured arithmetic with
a guess, which is the mistake the whole design avoids.
"""

import base64
import hmac
import json
import os
import re
import time

import boto3
from botocore.config import Config

REGION = os.environ.get("BEDROCK_REGION", os.environ["AWS_REGION"])
MODEL_ID = os.environ["MODEL_ID"]
APP_TOKEN = os.environ["APP_TOKEN"]
ALLOWED_ORIGIN = os.environ.get("ALLOWED_ORIGIN", "*")
MAX_IMAGE_BYTES = int(os.environ.get("MAX_IMAGE_BYTES", 4 * 1024 * 1024))

_bedrock = boto3.client(
    "bedrock-runtime",
    region_name=REGION,
    config=Config(retries={"max_attempts": 2, "mode": "standard"}, read_timeout=60),
)

CONTAINERS = [
    "rice_bowl", "soup_bowl", "noodle_bowl", "small_plate", "plate",
    "large_plate", "lunchbox", "tray", "mug", "cup_large", "glass",
    "can_bottle", "palm", "pieces",
]
FILLS = ["light", "half", "most", "full", "heaped"]

SYSTEM = """You identify food in a photograph for a calorie tracker.

Return STRICT JSON and nothing else:
{"dishes":[{"name":"...","catalog":"...","container":"...","fill":"...","servings":1,"note":"..."}]}

Rules:
- One entry per DISTINCT dish or drink. A tray with soup, a vegetable plate, a
  meat plate and a bowl of rice is FOUR entries, not one. Do not merge them and
  do not invent a combined dish name.
- Ignore condiments served in tiny dipping saucers unless they are a real
  portion. Ignore anything that is not food.
- "name": the dish in Traditional Chinese, as a Taiwanese user would say it.
- "catalog": the single closest entry from the CATALOG list given by the user,
  copied EXACTLY. Use "" if nothing in the catalog is a reasonable match -- a
  wrong match is worse than none, because its per-100g nutrition will be applied.
- "container": one of %s
- "fill": how full that container is, one of %s
- "servings": number of portions visible, as a number (use piece counts for
  countable food such as dumplings).
- "note": at most 12 Traditional Chinese characters on anything that affects the
  calories (deep fried, heavy sauce, skin on). "" if nothing stands out.

Do NOT return calories, grams or weights. They are computed from the container
and fill by the client, against a calibrated table.""" % (CONTAINERS, FILLS)


def _resp(status, body, extra_headers=None):
    headers = {
        "content-type": "application/json; charset=utf-8",
        "access-control-allow-origin": ALLOWED_ORIGIN,
        "access-control-allow-headers": "authorization,content-type",
        "access-control-allow-methods": "POST,OPTIONS",
        "cache-control": "no-store",
    }
    if extra_headers:
        headers.update(extra_headers)
    return {
        "statusCode": status,
        "headers": headers,
        "body": json.dumps(body, ensure_ascii=False),
    }


def _authorised(event):
    hdrs = {k.lower(): v for k, v in (event.get("headers") or {}).items()}
    presented = (hdrs.get("authorization") or "").removeprefix("Bearer ").strip()
    # Constant-time: a timing oracle on a bearer token is cheap to avoid.
    return bool(presented) and hmac.compare_digest(presented, APP_TOKEN)


def _extract_json(text):
    """Models wrap JSON in prose or fences more often than they should."""
    text = re.sub(r"^```(?:json)?|```$", "", text.strip(), flags=re.MULTILINE).strip()
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        pass
    depth, start = 0, None
    for i, ch in enumerate(text):
        if ch == "{":
            if depth == 0:
                start = i
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0 and start is not None:
                try:
                    return json.loads(text[start:i + 1])
                except json.JSONDecodeError:
                    start = None
    raise ValueError("模型沒有回傳可解析的 JSON")


def handler(event, context):
    method = (event.get("requestContext", {})
                   .get("http", {})
                   .get("method", "POST")).upper()
    if method == "OPTIONS":
        return _resp(204, {})
    if method != "POST":
        return _resp(405, {"error": "只接受 POST"})
    if not _authorised(event):
        return _resp(401, {"error": "token 不正確"})

    try:
        raw = event.get("body") or "{}"
        if event.get("isBase64Encoded"):
            raw = base64.b64decode(raw).decode("utf-8")
        payload = json.loads(raw)
    except Exception as exc:
        return _resp(400, {"error": f"請求格式錯誤：{exc}"})

    b64 = (payload.get("image") or "").split(",")[-1]
    if not b64:
        return _resp(400, {"error": "沒有收到照片"})
    try:
        image_bytes = base64.b64decode(b64, validate=True)
    except Exception:
        return _resp(400, {"error": "照片不是有效的 base64"})
    if len(image_bytes) > MAX_IMAGE_BYTES:
        return _resp(413, {"error": f"照片超過 {MAX_IMAGE_BYTES // 1024} KB，請先縮圖"})

    fmt = "png" if payload.get("mime") == "image/png" else "jpeg"
    catalog = [str(c) for c in (payload.get("catalog") or [])][:800]

    user_blocks = [{"image": {"format": fmt, "source": {"bytes": image_bytes}}}]
    if catalog:
        user_blocks.append({"text": "CATALOG:\n" + "\n".join(catalog)})
    user_blocks.append({"text": "列出這張照片裡所有的菜。只回傳 JSON。"})

    t0 = time.time()
    try:
        out = _bedrock.converse(
            modelId=MODEL_ID,
            system=[{"text": SYSTEM}],
            messages=[{"role": "user", "content": user_blocks}],
            inferenceConfig={"maxTokens": 1200, "temperature": 0},
        )
    except _bedrock.exceptions.AccessDeniedException:
        return _resp(403, {"error": f"這個 AWS 帳號沒有 {MODEL_ID} 的存取權，"
                                    "請到 Bedrock 主控台 Model access 開通"})
    except _bedrock.exceptions.ThrottlingException:
        return _resp(429, {"error": "Bedrock 限流，稍後再試"})
    except Exception as exc:
        return _resp(502, {"error": f"Bedrock 呼叫失敗：{type(exc).__name__}: {exc}"})

    text = "".join(b.get("text", "") for b in out["output"]["message"]["content"])
    try:
        parsed = _extract_json(text)
    except ValueError as exc:
        # Hand back the raw text: the client falls back to the local engine and
        # this is the only way to see why the remote one was no use.
        return _resp(502, {"error": str(exc), "raw": text[:1500]})

    dishes = []
    for d in (parsed.get("dishes") or [])[:12]:
        if not isinstance(d, dict):
            continue
        try:
            servings = float(d.get("servings") or 1)
        except (TypeError, ValueError):
            servings = 1.0
        dishes.append({
            "name": str(d.get("name") or "").strip()[:40],
            "catalog": str(d.get("catalog") or "").strip()[:40],
            "container": d.get("container") if d.get("container") in CONTAINERS else None,
            "fill": d.get("fill") if d.get("fill") in FILLS else None,
            "servings": max(0.25, min(20.0, servings)),
            "note": str(d.get("note") or "").strip()[:40],
        })

    usage = out.get("usage", {})
    return _resp(200, {
        "dishes": dishes,
        "model": MODEL_ID,
        "ms": int((time.time() - t0) * 1000),
        "usage": {
            "input": usage.get("inputTokens"),
            "output": usage.get("outputTokens"),
        },
    })
