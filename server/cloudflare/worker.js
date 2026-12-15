/**
 * Kcal remote recognition proxy — Cloudflare Worker.
 *
 * Why this exists rather than an AWS Lambda
 * -----------------------------------------
 * The Lambda route died in the only AWS account available: `lambda:CreateFunction`
 * is an explicit deny on the permission set, and `bedrock:InvokeModel` is an
 * explicit deny in an Organizations SCP. Both are deliberate company-wide
 * controls, so there is nothing to route around. This Worker is the same proxy
 * on infrastructure the user owns personally. The Lambda implementation has
 * been deleted -- keeping it suggested a fallback that does not exist -- but it
 * is recoverable from git history.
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

/* --------------------------- nutrition lookup --------------------------- */

/**
 * Second mode: ask for per-100 g nutrition for a dish the catalog does not have.
 *
 * This is a deliberate exception to the rule the photo prompt ends with, and it
 * is worth being explicit about why. Everywhere else in this app the model is
 * forbidden from producing numbers, because data/foods.json is a measured table
 * and a model's guess dressed as a lookup is the failure this design exists to
 * avoid. The user asked for unknown dishes to be filled in anyway, so what comes
 * back here is an ESTIMATE and is flagged as one all the way to the UI -- never
 * merged into the shipped table, never shown as if it had been checked.
 *
 * Asking for per-100 g rather than per-portion keeps the container-geometry
 * portion model intact: the estimate replaces one row of the table, not the
 * arithmetic built on top of it.
 */
const FOOD_CATS = ['staple', 'protein', 'dish', 'veg', 'fruit', 'soup', 'drink', 'dairy', 'snack', 'sauce'];

const SYSTEM_NUTRITION = `You provide per-100-gram nutrition estimates for Taiwanese and East Asian dishes.

Return STRICT JSON and nothing else:
{"foods":[{"name":"...","kcal":0,"p":0,"c":0,"f":0,"serve":0,"dens":0,"cat":"...","note":"..."}]}

For every name the user gives, in the same order, one entry:
- "name": copied EXACTLY as given.
- "kcal","p","c","f": per 100 GRAMS of the food as normally served, including
  cooking oil and sauce. Grams for protein, carbohydrate and fat. These must be
  self-consistent: 4*p + 4*c + 9*f has to land within about 20% of kcal.
- "serve": grams in one typical single serving in Taiwan.
- "dens": g/ml, how heavy the food is for its volume. Soup near 1.0, rice around
  0.75, deep-fried or airy food 0.3 to 0.5, dense meat 1.0 to 1.1.
- "cat": one of ${JSON.stringify(FOOD_CATS)}
- "note": at most 14 Traditional Chinese characters saying what the figure
  assumes (with skin, sweetened, deep fried). "" if nothing matters.

Base the figures on the Taiwan FDA food composition database and USDA FoodData
Central where you can. If a dish is unfamiliar, estimate from its components and
say so in "note" -- do NOT refuse and do NOT return null.`;

/**
 * Reject a response that cannot be true, rather than letting it reach the table.
 *
 * The macro cross-check is the one that matters: a model asked for four numbers
 * will happily return a kcal that has nothing to do with the p/c/f beside it,
 * and that inconsistency is invisible once the row is in the database. 35% is
 * loose on purpose -- rounding and unlisted sugars and oils move it around --
 * but it still catches an answer that was not computed from anything.
 */
function validateFood(f) {
  const name = String(f?.name || '').trim().slice(0, 40);
  if (!name) return { ok: false, why: 'name 空白' };

  const num = (v, lo, hi) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= lo && n <= hi ? n : null;
  };
  // 900 is just above pure fat (884 kcal/100 g), so anything higher is wrong.
  const kcal = num(f.kcal, 0, 900);
  const p = num(f.p, 0, 100);
  const c = num(f.c, 0, 100);
  const fat = num(f.f, 0, 100);
  if (kcal === null) return { ok: false, why: `kcal ${f.kcal} 超出 0-900` };
  if (p === null || c === null || fat === null) return { ok: false, why: '三大營養素不是 0-100 的數字' };

  const fromMacros = 4 * p + 4 * c + 9 * fat;
  if (kcal > 20 && fromMacros > 0) {
    const off = Math.abs(fromMacros - kcal) / kcal;
    if (off > 0.35) {
      return { ok: false, why: `kcal ${kcal} 與 4p+4c+9f=${Math.round(fromMacros)} 差 ${Math.round(off * 100)}%` };
    }
  }

  return {
    ok: true,
    food: {
      name,
      kcal: Math.round(kcal * 10) / 10,
      p: Math.round(p * 10) / 10,
      c: Math.round(c * 10) / 10,
      f: Math.round(fat * 10) / 10,
      serve: num(f.serve, 1, 2000) ?? 200,
      dens: num(f.dens, 0.2, 1.5) ?? 0.8,
      cat: FOOD_CATS.includes(f.cat) ? f.cat : 'dish',
      note: String(f.note || '').trim().slice(0, 40),
    },
  };
}


/* ------------------------------- providers ------------------------------- */

/**
 * Both adapters return { text, usage }. Keeping them this small is the point:
 * the prompt, the validation and the response shape are shared, so swapping
 * provider cannot change what the client sees.
 */
const PROVIDERS = {
  async anthropic({ key, model, imageB64, mime, catalog, names, tuning }) {
    // `names` set means a nutrition lookup, which carries no image at all.
    const content = names
      ? [{ type: 'text', text: `NAMES:\n${names.join('\n')}` }]
      : [
        { type: 'image', source: { type: 'base64', media_type: mime, data: imageB64 } },
        ...(catalog.length ? [{ type: 'text', text: `CATALOG:\n${catalog.join('\n')}` }] : []),
        { type: 'text', text: USER_TEXT },
      ];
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
        ...tuning,
        system: names ? SYSTEM_NUTRITION : SYSTEM,
        // NO assistant prefill. Seeding the reply with "{" is the usual way to
        // force JSON out of this provider, and it was tried here -- but
        // claude-sonnet-5-5 answers 400 "This model does not support assistant
        // message prefill", so it takes down BOTH modes. Unit tests with a mocked
        // provider passed it happily; only a real call caught it. JSON is kept on
        // the rails by the retry in callAndParse instead.
        messages: [{ role: 'user', content }],
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new ProviderError(res.status, body?.error?.message || `HTTP ${res.status}`);
    return {
      text: (body.content || []).map((c) => c.text || '').join(''),
      usage: { input: body.usage?.input_tokens, output: body.usage?.output_tokens },
    };
  },

  async gemini({ key, model, imageB64, mime, catalog, names, tuning }) {
    const reqParts = names
      ? [{ text: `NAMES:\n${names.join('\n')}` }]
      : [
        { inline_data: { mime_type: mime, data: imageB64 } },
        ...(catalog.length ? [{ text: `CATALOG:\n${catalog.join('\n')}` }] : []),
        { text: USER_TEXT },
      ];
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: names ? SYSTEM_NUTRITION : SYSTEM }] },
        contents: [{ role: 'user', parts: reqParts }],
        // Forces syntactically valid JSON, which removes a whole class of
        // parse failure. The lenient parser below stays anyway, because
        // "valid JSON" and "the shape we asked for" are different promises.
        generationConfig: { ...tuning, maxOutputTokens: 1200, responseMimeType: 'application/json' },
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

/* --------------------- unsupported-parameter healing -------------------- */

/**
 * Drop a tuning parameter the model refuses, and remember it.
 *
 * Within ten minutes of deploying, this proxy was broken twice by the provider's
 * API moving underneath it: first `claude-sonnet-4-5` was retired, then the
 * replacement answered `temperature is deprecated for this model`. Hardcoding
 * around each one in turn is a losing game, so the same self-heal applies --
 * read what the provider says, drop the named parameter, retry once, remember.
 *
 * Only these three can be dropped. Matching the error text alone would let an
 * unrelated message talk the proxy into silently omitting something that
 * matters, so the allowlist is the real guard and the regex only chooses within
 * it.
 */
const TUNABLE = ['temperature', 'top_p', 'top_k'];
const DEFAULT_TUNING = { temperature: 0 };
const UNSUPPORTED_RE = /[`'"]?(\w+)[`'"]?\s+(?:is|are)\s+(?:deprecated|not supported|unsupported|no longer supported)/i;

/** model -> params this model has already refused */
const droppedParams = new Map();
/** Exported so tests can reset the memo between cases. */
export const __droppedParams = droppedParams;

function tuningFor(model) {
  const dropped = droppedParams.get(model);
  if (!dropped) return { ...DEFAULT_TUNING };
  return Object.fromEntries(Object.entries(DEFAULT_TUNING).filter(([k]) => !dropped.has(k)));
}

/** Returns the parameter name to drop, or null if this error is something else. */
function unsupportedParam(message, model) {
  const m = UNSUPPORTED_RE.exec(message || '');
  if (!m) return null;
  const name = m[1].toLowerCase();
  if (!TUNABLE.includes(name)) return null;
  if (droppedParams.get(model)?.has(name)) return null;   // already dropped; not this
  return name;
}

/* ------------------------------ daily cap ------------------------------- */

/**
 * Bound what one day can cost.
 *
 * The app's token ships inside a public static site, so it is readable by anyone
 * who opens devtools, and ALLOWED_ORIGIN does not change that -- CORS restrains
 * other pages' JavaScript, never curl. The token therefore stops being a
 * security control and becomes a speed bump; this cap is what actually limits
 * the damage, by putting a ceiling on the provider bill.
 *
 * Deliberately approximate. KV is eventually consistent, so simultaneous
 * requests can read the same count and both be allowed -- the overshoot is a
 * handful of calls, which is irrelevant against the thing being prevented (a
 * flood running for hours). Making it exact needs a Durable Object, i.e. a paid
 * plan, to buy precision that has no value here.
 *
 * Counted BEFORE the provider call, not after: the cost is incurred the moment
 * the request leaves, whatever comes back. Counting successes only would let a
 * flood of calls that fail late run up a real bill against a quota that never
 * moves.
 */
const DEFAULT_DAILY_LIMIT = 200;

const quotaMessage = (q) =>
  `今天的辨識次數已用完（每日上限 ${q.limit} 次），明天 UTC 00:00 重置。`
  + '上限是用來擋住 token 外流後把額度燒光，要調整請改 wrangler.toml 的 DAILY_LIMIT。';

async function reserveQuota(env) {
  const limit = Number(env.DAILY_LIMIT ?? DEFAULT_DAILY_LIMIT);

  // No binding means no cap. The worker stays deployable without the KV
  // namespace, rather than refusing every request when it is missing.
  if (!env.QUOTA || !Number.isFinite(limit) || limit <= 0) return { ok: true, remaining: null };

  const key = `used:${new Date().toISOString().slice(0, 10)}`;   // UTC day
  let used;
  try {
    used = Number(await env.QUOTA.get(key)) || 0;
  } catch {
    // KV unavailable: serve rather than break the app over a storage blip. The
    // provider's own spend limit is the backstop for the window this opens.
    return { ok: true, remaining: null };
  }
  if (used >= limit) return { ok: false, remaining: 0, limit };

  // Only allowed requests write, so writes per day are capped by `limit` -- it
  // stays inside the free plan's 1000 daily writes as long as the cap does.
  try {
    await env.QUOTA.put(key, String(used + 1), { expirationTtl: 172800 });
  } catch { /* counted approximately; see above */ }
  return { ok: true, remaining: Math.max(0, limit - used - 1), limit };
}

class ProviderError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/* --------------------------- model discovery ---------------------------- */

/**
 * Ask the provider which models it has, instead of hardcoding an id.
 *
 * A pinned id rots: `claude-sonnet-4-5` was retired on 2026-11-30 and the proxy
 * started failing with "model was not found" even though the key was perfectly
 * good. There is no version of that bug worth keeping -- the provider is the
 * only authority on what it currently serves, and it will answer for free.
 *
 * Cached per isolate, so this costs one extra request per cold start, and
 * invalidated when a call comes back saying the model is gone (see callProvider),
 * which is how a retirement mid-deployment heals itself.
 */
const modelCache = new Map();
/** Exported so tests can reset discovery between cases. */
export const __modelCache = modelCache;

const RETIRED_RE = /not[_ ]?found|was retired|deprecat|does not exist|invalid[_ ]?model/i;

async function resolveModel(provider, env) {
  if (env.MODEL) return env.MODEL;
  const cached = modelCache.get(provider.name);
  if (cached) return cached;

  const picked = provider.name === 'anthropic'
    ? await listAnthropicModels(provider.key)
    : await listGeminiModels(provider.key);
  if (!picked) throw new ProviderError(502, `${provider.name} 沒有回報任何可用的視覺模型，請在 wrangler.toml 設 MODEL`);
  modelCache.set(provider.name, picked);
  return picked;
}

/** Newest first within the preferred family. Anthropic does not flag vision in
 *  the list, but every current Claude accepts images. */
async function listAnthropicModels(key) {
  const res = await fetch('https://api.anthropic.com/v1/models?limit=100', {
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ProviderError(res.status, body?.error?.message || `無法列出模型 (HTTP ${res.status})`);
  const models = (body.data || []).filter((m) => m?.id);
  const rank = (id) => (
    /sonnet/i.test(id) ? 0 : /opus/i.test(id) ? 1 : /haiku/i.test(id) ? 2 : 3
  );
  models.sort((a, b) => rank(a.id) - rank(b.id)
    || String(b.created_at || '').localeCompare(String(a.created_at || ''))
    || b.id.localeCompare(a.id));
  return models[0]?.id || null;
}

async function listGeminiModels(key) {
  const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', {
    headers: { 'x-goog-api-key': key },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ProviderError(res.status, body?.error?.message || `無法列出模型 (HTTP ${res.status})`);
  const models = (body.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
    // Exclude the lines that cannot take an image at all.
    .filter((m) => !/embedding|aqa|imagen|veo|tts/i.test(m.name || ''));
  const rank = (n) => (/flash/i.test(n) ? 0 : /pro/i.test(n) ? 1 : 2);
  models.sort((a, b) => rank(a.name) - rank(b.name) || b.name.localeCompare(a.name));
  return models[0]?.name?.replace(/^models\//, '') || null;
}

/**
 * One retry after a retirement. The provider's own error text is the signal --
 * guessing from a status code would catch unrelated 404s too.
 */
/**
 * Call the provider and parse its answer, retrying once if it was not JSON.
 *
 * A malformed reply here is stochastic, not deterministic -- the same request
 * usually succeeds on the next attempt -- so one retry removes most of what a
 * user would otherwise see. One, not a loop, because it costs a second call, and
 * the quota was charged for the request either way.
 */
async function callAndParse(provider, env, args) {
  let last;
  for (let attempt = 0; attempt < 2; attempt++) {
    const { out, model } = await callProvider(provider, env, args);
    try {
      return { out, model, parsed: extractJson(out.text) };
    } catch (e) {
      last = { e, out, model };
    }
  }
  const err = new ProviderError(502, `回傳不是 JSON：${last.e.message}`);
  err.raw = (last.out.text || '').slice(0, 800);
  throw err;
}

async function callProvider(provider, env, args) {
  let model = await resolveModel(provider, env);

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const out = await PROVIDERS[provider.name]({ ...provider, model, ...args, tuning: tuningFor(model) });
      return { out, model };
    } catch (e) {
      const msg = e.message || '';

      // The provider refused a tuning parameter: drop it and go again.
      const param = unsupportedParam(msg, model);
      if (param) {
        if (!droppedParams.has(model)) droppedParams.set(model, new Set());
        droppedParams.get(model).add(param);
        continue;
      }

      // The model is gone: re-discover, unless an id was pinned by hand or the
      // fresh lookup hands back the same one, in which case retrying is futile.
      if (!env.MODEL && RETIRED_RE.test(msg)) {
        modelCache.delete(provider.name);
        const fresh = await resolveModel(provider, env);
        if (fresh !== model) { model = fresh; continue; }
      }

      throw e;
    }
  }
  throw new ProviderError(502, '供應商連續拒絕了多個請求參數，請在 wrangler.toml 指定 MODEL');
}

/* -------------------------------- helpers -------------------------------- */

function pickProvider(env) {
  if (env.PROVIDER === 'anthropic' || (!env.PROVIDER && env.ANTHROPIC_API_KEY)) {
    if (!env.ANTHROPIC_API_KEY) throw new ProviderError(500, '未設定 ANTHROPIC_API_KEY');
    // No default model id on purpose -- see resolveModel(). Pinning one here is
    // what broke when claude-sonnet-4-5 was retired.
    return { name: 'anthropic', key: env.ANTHROPIC_API_KEY };
  }
  if (!env.GEMINI_API_KEY) {
    throw new ProviderError(500, '未設定任何模型金鑰：請用 wrangler secret put 設 GEMINI_API_KEY 或 ANTHROPIC_API_KEY');
  }
  return { name: 'gemini', key: env.GEMINI_API_KEY };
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

    // Nutrition lookup: a different job on the same endpoint, so the client
    // keeps one URL and one token and the quota covers both. Checked before the
    // image, because this mode legitimately has no image.
    const names = Array.isArray(payload.lookup)
      ? [...new Set(payload.lookup.map((x) => String(x || '').trim()).filter(Boolean))].slice(0, 8)
      : null;
    if (names && !names.length) return json(env, 400, { error: 'lookup 是空的' });

    if (names) {
      const quotaL = await reserveQuota(env);
      if (!quotaL.ok) return json(env, 429, { error: quotaMessage(quotaL) });

      const tL = Date.now();
      let providerL, outL, modelL, parsedL;
      try {
        providerL = pickProvider(env);
        ({ out: outL, model: modelL, parsed: parsedL } = await callAndParse(providerL, env, { names }));
      } catch (e) {
        const status = e instanceof ProviderError ? e.status : 502;
        return json(env, status === 401 || status === 403 ? 502 : status, {
          error: status === 401 || status === 403
            ? `模型供應商拒絕了這個 API key：${e.message}`
            : `營養查詢失敗：${e.message}`,
          ...(e.raw ? { raw: e.raw } : {}),
        });
      }

      // Validated here rather than in the client: a figure that cannot be true
      // must never reach the food table, and the client is the easier thing to
      // bypass.
      const foods = [];
      const rejected = [];
      for (const f of (parsedL.foods || []).slice(0, 8)) {
        const v = validateFood(f);
        if (v.ok) foods.push(v.food);
        else rejected.push({ name: String(f?.name || '?').slice(0, 40), why: v.why });
      }
      return json(env, 200, {
        foods,
        rejected,
        asked: names,
        model: `${providerL.name}/${modelL}`,
        ms: Date.now() - tL,
        remaining: quotaL.remaining,
        usage: outL.usage,
      });
    }

    const imageB64 = String(payload.image || '').split(',').pop();
    if (!imageB64) return json(env, 400, { error: '沒有收到照片' });
    if (imageB64.length > MAX_IMAGE_B64) {
      return json(env, 413, { error: `照片太大（${Math.round(imageB64.length / 1024)} KB base64），請先縮圖` });
    }
    const mime = payload.mime === 'image/png' ? 'image/png' : 'image/jpeg';
    const catalog = (Array.isArray(payload.catalog) ? payload.catalog : []).slice(0, 800).map(String);

    const quota = await reserveQuota(env);
    if (!quota.ok) return json(env, 429, { error: quotaMessage(quota) });

    const t0 = Date.now();
    let provider, out, model, parsed;
    try {
      provider = pickProvider(env);
      ({ out, model, parsed } = await callAndParse(provider, env, { imageB64, mime, catalog }));
    } catch (e) {
      const status = e instanceof ProviderError ? e.status : 502;
      return json(env, status === 401 || status === 403 ? 502 : status, {
        // A provider auth failure must NOT surface as 401, or the app will tell
        // the user their own token is wrong when it is the server's key.
        error: status === 401 || status === 403
          ? `模型供應商拒絕了這個 API key：${e.message}`
          : `模型呼叫失敗：${e.message}`,
        // Hand back the raw text when the reply would not parse: it is the only
        // way to see why the model was no use.
        ...(e.raw ? { raw: e.raw } : {}),
      });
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
      model: `${provider.name}/${model}`,
      ms: Date.now() - t0,
      remaining: quota.remaining,
      usage: out.usage,
    });
  },
};
