/**
 * Kcal remote recognition proxy — Cloudflare Worker.
 *
 * Why this exists rather than the Lambda in ../
 * ---------------------------------------------
 * The Lambda route died in the only AWS account available: `lambda:CreateFunction`
 * is an explicit deny on the permission set, and `bedrock:InvokeModel` is an
 * explicit deny in an Organizations SCP. Both are deliberate company-wide
 * controls, so there is nothing to route around. This Worker is the same proxy
 * on infrastructure the user owns personally.
 *
 * The request and response contract is IDENTICAL to handler.py, so the client
 * needs no changes at all -- only a different endpoint URL.
 *
 * What it does NOT do
 * -------------------
 * It does not compute calories or grams. The app's portion model -- container
 * volume x fill ratio x plate factor x food density -- is calibrated against
 * real servings and stays on the client, as does the per-100 g table. The model
 * is asked only for what it is good at and the local SigLIP engine is bad at:
 * naming each distinct dish, and judging its container and how full it is.
 *
 * The base64 image is forwarded WITHOUT being decoded. Both provider APIs take
 * base64 directly, and decoding a 500 KB photo would be the only thing in here
 * heavy enough to trouble the free plan's 10 ms CPU budget.
 */

const CONTAINERS = [
  'rice_bowl', 'soup_bowl', 'noodle_bowl', 'small_plate', 'plate',
  'large_plate', 'lunchbox', 'tray', 'mug', 'cup_large', 'glass',
  'can_bottle', 'palm', 'pieces',
];
const FILLS = ['light', 'half', 'most', 'full', 'heaped'];
const MAX_IMAGE_B64 = 6 * 1024 * 1024;   // ~4.5 MB of actual image

const SYSTEM = `You identify food in a photograph for a calorie tracker.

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
- "container": one of ${JSON.stringify(CONTAINERS)}
- "fill": how full that container is, one of ${JSON.stringify(FILLS)}
- "servings": number of portions visible, as a number (use piece counts for
  countable food such as dumplings).
- "note": at most 12 Traditional Chinese characters on anything that affects the
  calories (deep fried, heavy sauce, skin on). "" if nothing stands out.

Do NOT return calories, grams or weights. They are computed from the container
and fill by the client, against a calibrated table.`;

const USER_TEXT = '列出這張照片裡所有的菜。只回傳 JSON。';

/* ------------------------------- providers ------------------------------- */

/**
 * Both adapters return { text, usage }. Keeping them this small is the point:
 * the prompt, the validation and the response shape are shared, so swapping
 * provider cannot change what the client sees.
 */
const PROVIDERS = {
  async anthropic({ key, model, imageB64, mime, catalog }) {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: 1200,
        temperature: 0,
        system: SYSTEM,
        messages: [{
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: mime, data: imageB64 } },
            ...(catalog.length ? [{ type: 'text', text: `CATALOG:\n${catalog.join('\n')}` }] : []),
            { type: 'text', text: USER_TEXT },
          ],
        }],
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new ProviderError(res.status, body?.error?.message || `HTTP ${res.status}`);
    return {
      text: (body.content || []).map((c) => c.text || '').join(''),
      usage: { input: body.usage?.input_tokens, output: body.usage?.output_tokens },
    };
  },

  async gemini({ key, model, imageB64, mime, catalog }) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM }] },
        contents: [{
          role: 'user',
          parts: [
            { inline_data: { mime_type: mime, data: imageB64 } },
            ...(catalog.length ? [{ text: `CATALOG:\n${catalog.join('\n')}` }] : []),
            { text: USER_TEXT },
          ],
        }],
        // Forces syntactically valid JSON, which removes a whole class of
        // parse failure. The lenient parser below stays anyway, because
        // "valid JSON" and "the shape we asked for" are different promises.
        generationConfig: { temperature: 0, maxOutputTokens: 1200, responseMimeType: 'application/json' },
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new ProviderError(res.status, body?.error?.message || `HTTP ${res.status}`);
    const parts = body.candidates?.[0]?.content?.parts || [];
    return {
      text: parts.map((p) => p.text || '').join(''),
      usage: {
        input: body.usageMetadata?.promptTokenCount,
        output: body.usageMetadata?.candidatesTokenCount,
      },
    };
  },
};

class ProviderError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/* -------------------------------- helpers -------------------------------- */

function pickProvider(env) {
  if (env.PROVIDER === 'anthropic' || (!env.PROVIDER && env.ANTHROPIC_API_KEY)) {
    if (!env.ANTHROPIC_API_KEY) throw new ProviderError(500, '未設定 ANTHROPIC_API_KEY');
    return {
      name: 'anthropic',
      key: env.ANTHROPIC_API_KEY,
      model: env.MODEL || 'claude-sonnet-4-5',
    };
  }
  if (!env.GEMINI_API_KEY) {
    throw new ProviderError(500, '未設定任何模型金鑰：請用 wrangler secret put 設 GEMINI_API_KEY 或 ANTHROPIC_API_KEY');
  }
  return {
    name: 'gemini',
    key: env.GEMINI_API_KEY,
    model: env.MODEL || 'gemini-2.5-flash',
  };
}

/** Constant-time compare: a timing oracle on a bearer token is cheap to avoid. */
function tokenMatches(presented, expected) {
  if (!presented || !expected || presented.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < presented.length; i++) diff |= presented.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

/** Models wrap JSON in prose or fences more often than they should. */
function extractJson(text) {
  const stripped = text.trim().replace(/^```(?:json)?/m, '').replace(/```$/m, '').trim();
  try { return JSON.parse(stripped); } catch { /* fall through */ }
  let depth = 0, start = -1;
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (ch === '{') { if (depth === 0) start = i; depth++; }
    else if (ch === '}') {
      depth--;
      if (depth === 0 && start >= 0) {
        try { return JSON.parse(stripped.slice(start, i + 1)); } catch { start = -1; }
      }
    }
  }
  throw new ProviderError(502, '模型沒有回傳可解析的 JSON');
}

const cors = (env) => ({
  'access-control-allow-origin': env.ALLOWED_ORIGIN || '*',
  'access-control-allow-headers': 'authorization,content-type',
  'access-control-allow-methods': 'POST,OPTIONS',
  'access-control-max-age': '86400',
  vary: 'Origin',
});

const json = (env, status, body) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...cors(env) },
});

/* --------------------------------- entry --------------------------------- */

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(env) });
    if (request.method !== 'POST') return json(env, 405, { error: '只接受 POST' });

    const presented = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
    if (!tokenMatches(presented, env.APP_TOKEN || '')) return json(env, 401, { error: 'token 不正確' });

    let payload;
    try {
      payload = await request.json();
    } catch (e) {
      return json(env, 400, { error: `請求格式錯誤：${e.message}` });
    }

    const imageB64 = String(payload.image || '').split(',').pop();
    if (!imageB64) return json(env, 400, { error: '沒有收到照片' });
    if (imageB64.length > MAX_IMAGE_B64) {
      return json(env, 413, { error: `照片太大（${Math.round(imageB64.length / 1024)} KB base64），請先縮圖` });
    }
    const mime = payload.mime === 'image/png' ? 'image/png' : 'image/jpeg';
    const catalog = (Array.isArray(payload.catalog) ? payload.catalog : []).slice(0, 800).map(String);

    const t0 = Date.now();
    let provider, out;
    try {
      provider = pickProvider(env);
      out = await PROVIDERS[provider.name]({ ...provider, imageB64, mime, catalog });
    } catch (e) {
      const status = e instanceof ProviderError ? e.status : 502;
      return json(env, status === 401 || status === 403 ? 502 : status, {
        // A provider auth failure must NOT surface as 401, or the app will tell
        // the user their own token is wrong when it is the server's key.
        error: status === 401 || status === 403
          ? `模型供應商拒絕了這個 API key：${e.message}`
          : `模型呼叫失敗：${e.message}`,
      });
    }

    let parsed;
    try {
      parsed = extractJson(out.text);
    } catch (e) {
      // Hand back the raw text: the client falls back to the local engine, and
      // this is the only way to see why the remote one was no use.
      return json(env, 502, { error: e.message, raw: (out.text || '').slice(0, 1500) });
    }

    const dishes = (Array.isArray(parsed.dishes) ? parsed.dishes : []).slice(0, 12)
      .filter((d) => d && typeof d === 'object')
      .map((d) => {
        const servings = Number(d.servings);
        return {
          name: String(d.name || '').trim().slice(0, 40),
          catalog: String(d.catalog || '').trim().slice(0, 40),
          container: CONTAINERS.includes(d.container) ? d.container : null,
          fill: FILLS.includes(d.fill) ? d.fill : null,
          servings: Number.isFinite(servings) ? Math.min(20, Math.max(0.25, servings)) : 1,
          note: String(d.note || '').trim().slice(0, 40),
        };
      });

    return json(env, 200, {
      dishes,
      model: `${provider.name}/${provider.model}`,
      ms: Date.now() - t0,
      usage: out.usage,
    });
  },
};
