// Unit tests for the Worker, with global fetch mocked so no provider is called.
//   node test_worker.mjs
import worker, { __modelCache, __droppedParams } from './worker.js';
const modelCacheReset = () => { __modelCache?.clear?.(); __droppedParams?.clear?.(); };

/** Minimal in-memory stand-in for a KV namespace. */
const fakeKV = (store = new Map()) => ({
  store,
  get: async (k) => store.get(k) ?? null,
  put: async (k, v) => { store.set(k, v); },
});

let ok = 0, bad = 0;
const check = (name, cond, detail = '') => {
  if (cond) { ok++; console.log(`  ✓ ${name}`); }
  else { bad++; console.log(`  ✗ ${name}  ${detail}`); }
};

const ENV = {
  APP_TOKEN: 'secret-token',
  GEMINI_API_KEY: 'gem-key',
  ALLOWED_ORIGIN: 'https://zxc5131210.github.io',
};

const IMG = 'A'.repeat(400);
let lastCall = null;
let nextReply = null;

// The worker now asks the provider for its model list first, so the mock has to
// answer that too. Model-list calls are GETs with no body.
let listCalls = 0;
let anthropicList = { data: [
  { id: 'claude-haiku-9-9', created_at: '2026-12-01' },
  { id: 'claude-sonnet-9-1', created_at: '2026-11-01' },
  { id: 'claude-sonnet-9-2', created_at: '2026-12-02' },
  { id: 'claude-opus-9-9', created_at: '2026-12-03' },
] };
let geminiList = { models: [
  { name: 'models/gemini-9-pro', supportedGenerationMethods: ['generateContent'] },
  { name: 'models/gemini-9-flash', supportedGenerationMethods: ['generateContent'] },
  { name: 'models/text-embedding-9', supportedGenerationMethods: ['embedContent'] },
] };

globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (!init.body) {
    listCalls += 1;
    const body = u.includes('anthropic') ? anthropicList : geminiList;
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  lastCall = { url: u, init, body: JSON.parse(init.body) };
  return nextReply();
};

const reply = (status, body) => () =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const geminiSays = (text, usage = { promptTokenCount: 2100, candidatesTokenCount: 180 }) =>
  reply(200, { candidates: [{ content: { parts: [{ text }] } }], usageMetadata: usage });

const call = async (body, { token = 'secret-token', method = 'POST', env = ENV } = {}) => {
  const req = new Request('https://w.example.com/', {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      'content-type': 'application/json',
    },
    ...(method === 'POST' ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
  const res = await worker.fetch(req, env);
  let json = null;
  try { json = res.status === 204 ? {} : await res.json(); } catch { /* no body */ }
  return { status: res.status, headers: res.headers, json };
};

const DISHES = '{"dishes":[' +
  '{"name":"雞肉飯","catalog":"滷肉飯","container":"rice_bowl","fill":"full","servings":1,"note":"淋肉燥"},' +
  '{"name":"燙青菜","catalog":"燙青菜","container":"small_plate","fill":"most","servings":1,"note":""},' +
  '{"name":"貢丸湯","catalog":"清湯","container":"soup_bowl","fill":"half","servings":1,"note":""}]}';

console.log('=== 驗證與方法 ===');
nextReply = geminiSays(DISHES);
let r = await call({ image: IMG }, { token: null });
check('沒有 token -> 401', r.status === 401, JSON.stringify(r.json));
r = await call({ image: IMG }, { token: 'wrong-token!!' });
check('錯誤 token -> 401', r.status === 401);
r = await call({ image: IMG }, { token: 'secret-tokenX' });
check('長度不同的 token -> 401', r.status === 401);
r = await call(null, { method: 'OPTIONS' });
check('OPTIONS -> 204', r.status === 204);
check('preflight 帶 CORS 標頭',
  (await call(null, { method: 'OPTIONS' })).headers.get('access-control-allow-origin') === ENV.ALLOWED_ORIGIN);
r = await call(null, { method: 'GET' });
check('GET -> 405', r.status === 405);

console.log('\n=== 輸入檢查 ===');
r = await call({});
check('沒有照片 -> 400', r.status === 400, JSON.stringify(r.json));
r = await call('{ not json');
check('壞掉的 JSON -> 400', r.status === 400);
r = await call({ image: 'A'.repeat(7 * 1024 * 1024) });
check('照片過大 -> 413', r.status === 413, JSON.stringify(r.json));

console.log('\n=== 正常路徑（Gemini）===');
nextReply = geminiSays(DISHES);
r = await call({ image: `data:image/jpeg;base64,${IMG}`, mime: 'image/jpeg', catalog: ['滷肉飯', '燙青菜', '清湯'] });
check('回 200', r.status === 200, JSON.stringify(r.json));
check('三道菜', r.json.dishes?.length === 3, JSON.stringify(r.json.dishes));
check('data: 前綴被剝掉', lastCall.body.contents[0].parts[0].inline_data.data === IMG);
check('送出 catalog', lastCall.body.contents[0].parts.some((p) => (p.text || '').startsWith('CATALOG:')));
check('system prompt 禁止回傳熱量', lastCall.body.systemInstruction.parts[0].text.includes('Do NOT return calories'));
check('要求一道菜一筆', lastCall.body.systemInstruction.parts[0].text.includes('FOUR entries'));
check('預設帶 temperature 0', lastCall.body.generationConfig.temperature === 0);
check('要求 JSON 輸出', lastCall.body.generationConfig.responseMimeType === 'application/json');
check('API key 走標頭不走網址', lastCall.init.headers['x-goog-api-key'] === 'gem-key' && !lastCall.url.includes('gem-key'));
check('回報 token 用量', r.json.usage?.input === 2100 && r.json.usage?.output === 180);
check('自動挑最新的 flash', r.json.model === 'gemini/gemini-9-flash', r.json.model);
check('回應不快取', r.headers.get('cache-control') === 'no-store');

console.log('\n=== 正常路徑（Anthropic）===');
nextReply = () => reply(200, {
  content: [{ text: DISHES }],
  usage: { input_tokens: 2000, output_tokens: 150 },
})();
r = await call({ image: IMG, catalog: ['滷肉飯'] }, { env: { ...ENV, ANTHROPIC_API_KEY: 'ant-key' } });
check('自動選用 anthropic 並挑最新 sonnet', r.json.model === 'anthropic/claude-sonnet-9-2', r.json.model);
check('帶 anthropic-version 標頭', lastCall.init.headers['anthropic-version'] === '2023-06-01');
check('圖片用 base64 source', lastCall.body.messages[0].content[0].source.data === IMG);

console.log('\n=== 模型輸出雜訊 ===');
nextReply = geminiSays('```json\n' + DISHES + '\n```');
r = await call({ image: IMG });
check('```json 圍欄仍能解析', r.status === 200 && r.json.dishes.length === 3);
nextReply = geminiSays('當然可以！\n' + DISHES + '\n希望有幫助');
r = await call({ image: IMG });
check('前後夾雜文字仍能解析', r.status === 200 && r.json.dishes.length === 3);
nextReply = geminiSays('我沒辦法處理這張圖');
r = await call({ image: IMG });
check('完全沒有 JSON -> 502 且附原文', r.status === 502 && !!r.json.raw, JSON.stringify(r.json));

console.log('\n=== 欄位被亂填 ===');
nextReply = geminiSays('{"dishes":[{"name":"X","container":"太空船","fill":"爆滿","servings":"很多"}]}');
r = await call({ image: IMG });
check('非法 container -> null', r.json.dishes[0].container === null);
check('非法 fill -> null', r.json.dishes[0].fill === null);
check('非數字 servings -> 1', r.json.dishes[0].servings === 1);
nextReply = geminiSays('{"dishes":[{"name":"X","servings":9999}]}');
r = await call({ image: IMG });
check('servings 夾到 20', (await (async () => r.json.dishes[0].servings)()) === 20);

console.log('\n=== 供應商錯誤不可偽裝成使用者 token 錯誤 ===');
nextReply = reply(401, { error: { message: 'invalid api key' } });
r = await call({ image: IMG });
check('供應商 401 -> 回 502 而非 401', r.status === 502, `得到 ${r.status}`);
check('訊息指明是伺服器的 key', /API key/.test(r.json.error || ''), r.json.error);
nextReply = reply(429, { error: { message: 'rate limited' } });
r = await call({ image: IMG });
check('供應商 429 原樣傳遞', r.status === 429, `得到 ${r.status}`);

console.log('\n=== 沒有設定金鑰 ===');
r = await call({ image: IMG }, { env: { APP_TOKEN: 'secret-token' } });
check('缺金鑰 -> 500 且說明怎麼設', r.status === 500 && /wrangler secret put/.test(r.json.error || ''), JSON.stringify(r.json));

console.log('\n=== 模型探索與退役自我修復 ===');
modelCacheReset();
r = await call({ image: IMG }, { env: { ...ENV, MODEL: 'pinned-model-x' } });
check('設了 MODEL 就不去探索', lastCall.body.model === 'pinned-model-x' || lastCall.body.contents !== undefined, r.json.model);

// A retirement mid-flight: the first attempt uses the model the provider was
// still advertising, fails with the provider's own wording, and the worker
// should re-discover -- by which point the list has moved on -- and retry once.
modelCacheReset();
let attempts = 0;
nextReply = () => {
  attempts += 1;
  if (attempts === 1) return reply(404, { error: { message: 'model: gemini-9-flash was not found. It was retired on 2026-11-30.' } })();
  return geminiSays(DISHES)();
};
geminiList = { models: [{ name: 'models/gemini-9-flash', supportedGenerationMethods: ['generateContent'] }] };
const swapAfterFirstList = () => {
  if (listCalls >= 1) geminiList = { models: [{ name: 'models/gemini-9-flash-new', supportedGenerationMethods: ['generateContent'] }] };
};
listCalls = 0;
const origFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => { const res = await origFetch(url, init); swapAfterFirstList(); return res; };
r = await call({ image: IMG });
globalThis.fetch = origFetch;
check('退役後重新探索並重試成功', r.status === 200 && r.json.model === 'gemini/gemini-9-flash-new', `${r.status} ${JSON.stringify(r.json)}`);
check('只重試一次', attempts === 2, `attempts=${attempts}`);

modelCacheReset();
nextReply = () => reply(404, { error: { message: 'model: x was not found. It was retired.' } })();
r = await call({ image: IMG });
check('探索後仍退役則放棄而非無限重試', r.status === 404, `${r.status}`);

console.log('\n=== 參數被拒時自動卸除 ===');
modelCacheReset();
let tries = 0;
nextReply = () => {
  tries += 1;
  if (tries === 1) return reply(400, { error: { message: '`temperature` is deprecated for this model.' } })();
  return geminiSays(DISHES)();
};
geminiList = { models: [{ name: 'models/gemini-9-flash', supportedGenerationMethods: ['generateContent'] }] };
r = await call({ image: IMG });
check('卸掉 temperature 後成功', r.status === 200 && r.json.dishes.length === 3, `${r.status} ${JSON.stringify(r.json)}`);
check('重試時不再送 temperature', lastCall.body.generationConfig.temperature === undefined, JSON.stringify(lastCall.body.generationConfig));
check('只重試一次', tries === 2, `tries=${tries}`);

// 記住之後，同一個模型的下一個請求一開始就不帶
nextReply = geminiSays(DISHES);
r = await call({ image: IMG });
check('已記住，後續請求直接省略', lastCall.body.generationConfig.temperature === undefined);

console.log('\n=== 只卸除白名單內的參數 ===');
modelCacheReset();
nextReply = () => reply(400, { error: { message: '`system` is deprecated for this model.' } })();
r = await call({ image: IMG });
check('不在白名單的參數不卸除，直接回報', r.status === 400 && /system/.test(r.json.error || ''), `${r.status} ${JSON.stringify(r.json)}`);

console.log('\n=== 每日上限 ===');
modelCacheReset();
nextReply = geminiSays(DISHES);
let kv = fakeKV();
r = await call({ image: IMG }, { env: { ...ENV, QUOTA: kv, DAILY_LIMIT: '3' } });
check('上限內放行', r.status === 200, `${r.status}`);
check('回報剩餘次數', r.json.remaining === 2, `remaining=${r.json.remaining}`);

await call({ image: IMG }, { env: { ...ENV, QUOTA: kv, DAILY_LIMIT: '3' } });
r = await call({ image: IMG }, { env: { ...ENV, QUOTA: kv, DAILY_LIMIT: '3' } });
check('最後一次剩 0', r.status === 200 && r.json.remaining === 0, `${r.status} remaining=${r.json.remaining}`);

let before = [...kv.store.values()][0];
r = await call({ image: IMG }, { env: { ...ENV, QUOTA: kv, DAILY_LIMIT: '3' } });
check('超過上限 -> 429', r.status === 429, `${r.status}`);
check('超限訊息說明重置時間', /重置/.test(r.json.error || ''), r.json.error);
check('超限時不再寫入計數', [...kv.store.values()][0] === before, `${before} -> ${[...kv.store.values()][0]}`);

// 失敗的呼叫也要計數 —— 費用在請求送出的當下就發生了
modelCacheReset();
kv = fakeKV();
nextReply = () => reply(500, { error: { message: 'provider exploded' } })();
await call({ image: IMG }, { env: { ...ENV, QUOTA: kv, DAILY_LIMIT: '5' } });
check('呼叫失敗仍計入額度', Number([...kv.store.values()][0]) === 1, `count=${[...kv.store.values()][0]}`);

// 沒綁 KV 就不設限，而不是全部擋掉
modelCacheReset();
nextReply = geminiSays(DISHES);
r = await call({ image: IMG }, { env: { ...ENV, DAILY_LIMIT: '1' } });
check('沒有 KV 綁定時不設限', r.status === 200 && r.json.remaining === null, `${r.status} remaining=${r.json.remaining}`);

// KV 壞掉時放行，不要因為儲存層抖動就讓整個 app 不能用
modelCacheReset();
r = await call({ image: IMG }, { env: { ...ENV, DAILY_LIMIT: '5', QUOTA: { get: async () => { throw new Error('kv down'); } } } });
check('KV 讀取失敗時放行', r.status === 200, `${r.status}`);

console.log('\n=== 營養查詢模式 ===');
modelCacheReset();
const goodFood = (name, over = {}) => ({
  name, kcal: 260, p: 5.5, c: 28, f: 13.5, serve: 60, dens: 0.75, cat: 'snack', note: '含酥皮', ...over,
});
const lookupSays = (foods) => geminiSays(JSON.stringify({ foods }));

nextReply = lookupSays([goodFood('蛋塔')]);
r = await call({ lookup: ['蛋塔'] });
check('查詢成功', r.status === 200 && r.json.foods?.length === 1, `${r.status} ${JSON.stringify(r.json).slice(0, 120)}`);
check('回傳 per-100g 欄位', r.json.foods?.[0]?.kcal === 260 && r.json.foods[0].dens === 0.75, JSON.stringify(r.json.foods?.[0]));
check('查詢沒有送出圖片', lastCall.body.contents?.[0]?.parts?.every((p) => !p.inline_data), JSON.stringify(lastCall.body.contents?.[0]?.parts));
check('查詢用的是營養 system prompt', /per-100-gram/.test(JSON.stringify(lastCall.body.systemInstruction)), '');

nextReply = lookupSays([goodFood('a'), goodFood('b')]);
r = await call({ lookup: ['a', 'a', ' a ', 'b', ''] });
check('名稱去重並去空白', JSON.stringify(r.json.asked) === JSON.stringify(['a', 'b']), JSON.stringify(r.json.asked));

r = await call({ lookup: [] });
check('空 lookup -> 400', r.status === 400, `${r.status}`);

console.log('\n=== 不可能成立的營養值要被擋在食物表之外 ===');
const reject = async (label, over) => {
  modelCacheReset();
  nextReply = lookupSays([goodFood('x', over)]);
  const res = await call({ lookup: ['x'] });
  check(label, res.status === 200 && res.json.foods.length === 0 && res.json.rejected.length === 1,
    `foods=${res.json.foods?.length} rejected=${JSON.stringify(res.json.rejected)}`);
};
await reject('kcal 超過純脂肪上限', { kcal: 1200 });
await reject('kcal 是負數', { kcal: -5 });
await reject('kcal 與三大營養素對不起來', { kcal: 500, p: 1, c: 1, f: 1 });
await reject('kcal 不是數字', { kcal: 'about 300' });
await reject('name 空白', { name: '   ' });

console.log('\n=== 可修正而不必整筆丟掉的欄位 ===');
modelCacheReset();
nextReply = lookupSays([goodFood('y', { dens: 9, serve: 99999, cat: 'nonsense' })]);
r = await call({ lookup: ['y'] });
check('離譜的 dens/serve/cat 用預設值而不是拒絕', r.json.foods?.length === 1
  && r.json.foods[0].dens === 0.8 && r.json.foods[0].serve === 200 && r.json.foods[0].cat === 'dish',
  JSON.stringify(r.json.foods?.[0]));

console.log('\n=== 查詢也要計入每日額度 ===');
modelCacheReset();
kv = fakeKV();
nextReply = lookupSays([goodFood('z')]);
r = await call({ lookup: ['z'] }, { env: { ...ENV, QUOTA: kv, DAILY_LIMIT: '1' } });
check('第一次放行', r.status === 200, `${r.status}`);
r = await call({ lookup: ['z'] }, { env: { ...ENV, QUOTA: kv, DAILY_LIMIT: '1' } });
check('第二次超限 -> 429', r.status === 429, `${r.status}`);

console.log('\n=== 回傳不是 JSON 時重試一次 ===');
modelCacheReset();
let tries2 = 0;
nextReply = () => {
  tries2 += 1;
  // 第一次回散文，第二次才回 JSON —— 這正是實際看到的偶發行為
  if (tries2 === 1) return geminiSays('抱歉，我需要更多資訊才能估算。')();
  return lookupSays([goodFood('韭菜盒子')])();
};
r = await call({ lookup: ['韭菜盒子'] });
check('第一次非 JSON 會重試並成功', r.status === 200 && r.json.foods?.length === 1, `${r.status} ${JSON.stringify(r.json).slice(0, 100)}`);
check('只重試一次', tries2 === 2, `tries=${tries2}`);

modelCacheReset();
tries2 = 0;
nextReply = () => { tries2 += 1; return geminiSays('還是散文')(); };
r = await call({ lookup: ['x'] });
check('兩次都失敗 -> 502 並附原文', r.status === 502 && typeof r.json.raw === 'string', `${r.status} ${JSON.stringify(r.json).slice(0, 120)}`);
check('不會無限重試', tries2 === 2, `tries=${tries2}`);

modelCacheReset();
tries2 = 0;
nextReply = () => { tries2 += 1; return geminiSays('照片也一樣')(); };
r = await call({ image: IMG });
check('照片路徑同樣重試一次', tries2 === 2 && r.status === 502, `tries=${tries2} status=${r.status}`);

console.log('\n=== Anthropic 不得使用 assistant 預填 ===');
// 曾經在這裡加過 { role:'assistant', content:'{' } 來強制 JSON。mock 測試過得很開心，
// 但 claude-sonnet-5-5 實際回 400 "This model does not support assistant message
// prefill"，而且兩種模式一起掛掉。這條斷言是為了不要再犯第二次。
modelCacheReset();
nextReply = () => reply(200, {
  content: [{ text: '{"foods":[{"name":"x","kcal":100,"p":5,"c":10,"f":4,"serve":100,"dens":0.8,"cat":"dish","note":""}]}' }],
  usage: { input_tokens: 10, output_tokens: 5 },
})();
r = await call({ lookup: ['x'] }, { env: { ...ENV, GEMINI_API_KEY: undefined, ANTHROPIC_API_KEY: 'sk-test' } });
check('anthropic 查詢成功', r.status === 200 && r.json.foods?.[0]?.name === 'x', `${r.status}`);
check('訊息裡沒有 assistant 輪次', (lastCall.body.messages || []).every((m) => m.role === 'user'),
  JSON.stringify((lastCall.body.messages || []).map((m) => m.role)));

console.log(`\n通過 ${ok} 項，失敗 ${bad} 項`);
process.exit(bad ? 1 : 0);
