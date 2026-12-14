/**
 * vision.js — main-thread façade over vision.worker.js.
 */

import { foodPrompts, containerPrompts, fillPrompts, decoyPrompts, foods, promptFoods, reconcileContainer, defaultPortion } from './nutrition.js';

/**
 * Selectable engine tiers, layered on top of the always-on SigLIP base.
 *
 * needGB is the device memory below which the tier should not be loaded. These
 * are not download sizes -- a model costs far more resident than on disk,
 * because the runtime materialises every weight tensor when it creates the
 * session. Getting this wrong does not produce an error, it takes the tab down.
 */
export const ENGINES = [
  {
    id: 'none',
    name: '基礎',
    badge: 'base',
    vlmId: null,
    size: '201 MB',
    needGB: 0,
    desc: '只用 SigLIP 零樣本比對。辨識食物種類與容器，速度最快，任何有 WebGL/WASM 的裝置都能跑。',
  },
  {
    id: 'fast',
    name: '均衡',
    badge: 'rec',
    vlmId: 'onnx-community/FastVLM-0.5B-ONNX',
    size: '201 MB + 約 0.4 GB',
    needGB: 4,
    desc: '加上 Apple FastVLM 0.5B。能讀出照片裡的菜名與擺盤細節，修正基礎引擎抓錯的品項。建議從這一檔開始。',
  },
  {
    id: 'best',
    name: '最佳',
    badge: 'gpu',
    vlmId: 'onnx-community/Qwen3-VL-2B-Instruct-ONNX',
    size: '201 MB + 約 1.6 GB',
    needGB: 8,
    desc: 'Qwen3-VL 2B，瀏覽器內可跑的最強視覺模型之一，中式菜色最準。需要 WebGPU 與約 3 GB 顯存 — 手機上幾乎必定因記憶體不足而讓分頁被回收，建議只在桌機使用。',
  },
];

const state = {
  worker: null,
  ready: false,          // an engine is loaded and usable RIGHT NOW
  loading: false,        // a load is in flight (possibly an upgrade)
  engineId: 'none',      // the tier the user has chosen
  activeEngineId: null,  // the tier actually loaded
  pendingEngineId: null, // the tier currently downloading, if any
  device: null,
  vlm: null,
  req: 0,                // monotonic id for engine load requests
  listeners: new Set(),
};

export const onVision = (fn) => { state.listeners.add(fn); return () => state.listeners.delete(fn); };
const emit = (ev) => state.listeners.forEach((f) => f(ev));

export const visionState = () => ({ ...state, listeners: undefined });

function ensureWorker() {
  if (state.worker) return state.worker;
  state.worker = new Worker(new URL('./vision.worker.js', import.meta.url), { type: 'module' });
  state.worker.onmessage = (ev) => {
    const m = ev.data;
    // Discard anything belonging to a load the user has already moved on from.
    if (m.req != null && m.req !== state.req) return;

    if (m.type === 'ready') {
      state.ready = true;
      state.loading = false;
      state.activeEngineId = state.pendingEngineId ?? state.activeEngineId;
      state.pendingEngineId = null;
      state.device = m.device;
      state.vlm = m.vlm;
    } else if (m.type === 'error') {
      state.loading = false;
      state.pendingEngineId = null;
    }
    emit(m);
  };
  state.worker.onerror = (e) => {
    state.loading = false;
    state.pendingEngineId = null;
    emit({ type: 'error', message: `Worker 載入失敗：${e.message || 'unknown'}` });
  };
  return state.worker;
}

/**
 * Download + initialise the selected tier.
 *
 * Switching tier while a download is running does NOT take the app offline: the
 * engine already loaded stays usable and `ready` stays true, so photos can still
 * be analysed while a bigger model downloads behind it. The worker only swaps
 * the pipeline over once the replacement has finished loading.
 *
 * A stall watchdog guards the case that has no error of its own: if the worker
 * is killed (out of memory while the runtime allocates the model), the page
 * survives, no event ever arrives, and this promise would hang forever -- which
 * reads to the user as "the model just will not load", with nothing on screen
 * to explain it.
 */
export function initEngine(engineId, { stallMs = 90000 } = {}) {
  const eng = ENGINES.find((e) => e.id === engineId) || ENGINES[0];
  const req = ++state.req;
  state.engineId = eng.id;
  state.pendingEngineId = eng.id;
  state.loading = true;
  // NOTE: state.ready is deliberately NOT cleared here.
  emit({ type: 'loading', engine: eng, req });
  const w = ensureWorker();
  return new Promise((resolve, reject) => {
    let timer = null;
    const finish = (fn, arg) => { clearTimeout(timer); off(); fn(arg); };
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (req !== state.req) return;        // superseded; not our problem
        state.loading = false;
        state.pendingEngineId = null;
        const msg = `載入「${eng.name}」停滯超過 ${Math.round(stallMs / 1000)} 秒沒有任何進展。`
          + '常見原因是記憶體不足，瀏覽器把背景的推論執行緒回收了（這種情況不會有錯誤訊息）。'
          + '請改用更小的檔位，或關掉其他分頁後再試。';
        emit({ type: 'error', req, message: msg, stalled: true });
        finish(reject, new Error(msg));
      }, stallMs);
    };
    const off = onVision((m) => {
      if (m.req != null && m.req !== req) return;
      if (m.type === 'progress' || m.type === 'loading') { arm(); return; }
      if (m.type === 'ready') finish(resolve, m);
      else if (m.type === 'error') finish(reject, new Error(m.message));
    });
    arm();
    // Labels travel with init: the text encoder runs once here, inside the
    // progress bar, and is then disposed -- so taking a photo never pays for it.
    w.postMessage({
      type: 'init', vlmId: eng.vlmId || 'none', req,
      labels: {
        food: foodPrompts(),
        container: containerPrompts().map((c) => c.prompt),
        fill: fillPrompts().map((f) => f.prompt),
        decoy: decoyPrompts(),
      },
    });
  });
}

/* ------------------------------ cloud engine ---------------------------- */

const cloud = { endpoint: null, token: null };

export function setCloud({ endpoint, token }) {
  cloud.endpoint = (endpoint || '').trim() || null;
  cloud.token = (token || '').trim() || null;
}
export const cloudReady = () => !!(cloud.endpoint && cloud.token);

const blobToBase64 = (blob) => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = () => res(String(r.result).split(',')[1]);
  r.onerror = () => rej(new Error('無法讀取照片'));
  r.readAsDataURL(blob);
});

/**
 * Recognise via the Lambda proxy.
 *
 * The remote model is asked ONLY to name each dish and judge its container and
 * fill -- grams and calories still come from the local calibrated model and the
 * per-100 g table. Letting a language model return calories would swap measured
 * arithmetic for a guess, which is the thing this app is built to avoid.
 *
 * Every returned dish is matched back onto a row of foods.json, because that row
 * is where the nutrition comes from. A dish with no match is reported rather
 * than silently attached to a near-miss row whose numbers would then be applied.
 */
export async function analyzeRemote(blob, { catalog, timeoutMs = 60000 } = {}) {
  if (!cloudReady()) throw new Error('尚未設定雲端端點與 token');
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  let data;
  try {
    const res = await fetch(cloud.endpoint, {
      method: 'POST',
      signal: ctl.signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cloud.token}` },
      body: JSON.stringify({
        image: await blobToBase64(blob),
        mime: blob.type || 'image/jpeg',
        catalog: catalog ?? foods().map((f) => f.zh),
      }),
    });
    data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  } catch (e) {
    throw new Error(e.name === 'AbortError' ? '雲端辨識逾時' : (e.message || String(e)));
  } finally {
    clearTimeout(timer);
  }

  const unmatched = [];
  const dishes = [];
  for (const d of data.dishes || []) {
    const food = (d.catalog && byExactName(d.catalog)) || matchFood(d.name) || null;
    if (!food) { unmatched.push(d.name || d.catalog || '?'); continue; }
    dishes.push({
      food,
      score: 1,
      remoteName: d.name,
      note: d.note || '',
      container: reconcileContainer(food, d.container) || defaultPortion(food).container,
      fill: d.fill || defaultPortion(food).fill,
      servings: d.servings || 1,
    });
  }
  return {
    dishes,
    unmatched,
    meta: { ms: data.ms, model: data.model, usage: data.usage, remote: true },
  };
}

const byExactName = (zh) => foods().find((f) => f.zh === zh) || null;

/**
 * Scan one photo as overlapping tiles and return every region that holds food.
 *
 * Costs one image forward per tile -- roughly 0.5 s each on single-threaded
 * WASM -- so this is a deliberate action, not what every photo goes through.
 */
export function scanDishes(blob, { grid = 3, overlap = 0.5 } = {}) {
  if (!state.ready) return Promise.reject(new Error('模型尚未載入'));
  const w = ensureWorker();
  const cp = containerPrompts();
  const flp = fillPrompts();
  const table = promptFoods();

  return new Promise((resolve, reject) => {
    const off = onVision((m) => {
      if (m.type === 'scan-result') { off(); resolve(shapeScan(m, table)); }
      else if (m.type === 'error') { off(); reject(new Error(m.message)); }
    });
    w.postMessage({ type: 'scan-tiles', blob, grid, overlap, containerPrompts: cp, fillPrompts: flp });
  });
}

/**
 * Turn per-tile scores into a list of dishes.
 *
 * Only exact duplicates are removed -- the same food winning several tiles keeps
 * its best region. Merging *different* labels that are probably one dish was
 * tried and reverted: on a real tray, one plate of stir-fried cabbage came back
 * as 泡菜 in one tile and 醃菜／酸菜 in the next, but the rules that merge those
 * two (same category + adjacent, or one appearing in the other's top three) also
 * merged the rice bowl with the chicken plate, because 滷味 is in 滷肉飯's top
 * three and both are category `dish`. IoU cannot separate the cases either: on a
 * fixed grid at 50% overlap every neighbouring pair sits at about 0.2.
 *
 * Showing one dish twice is the better failure. The user deletes the extra with
 * the ✕ already on each row; losing a dish entirely is unrecoverable without
 * noticing it is missing, and "list everything on the tray" is the whole point.
 *
 * The runner-up foods of each region are carried through as alternatives,
 * because the measured behaviour is that the right dish is often second or third
 * (高麗菜 ranked second behind 泡菜) -- that puts the correction one tap away.
 */
function shapeScan(m, table, { max = 6 } = {}) {
  const byFood = new Map();
  for (const r of m.regions) {
    if (!r.isFood) continue;
    const top = r.foods[0];
    const food = table[top.i];
    if (!food) continue;
    const prev = byFood.get(food.id);
    if (prev && prev.score >= top.score) continue;
    byFood.set(food.id, {
      food,
      score: top.score,
      region: r.box,
      container: r.container,
      fill: r.fill,
      alternatives: r.foods.map((x) => ({ food: table[x.i], score: x.score })).filter((a) => a.food),
    });
  }
  const sorted = [...byFood.values()].sort((a, b) => b.score - a.score).slice(0, max);

  // Rescale against the best dish in THIS scan. The raw cosine similarities are
  // around 0.1, and rendering those as a percentage reads as 10% confidence,
  // which is not what they mean.
  const best = sorted[0]?.score || 1;
  const dishes = sorted.map((d) => ({ ...d, score: Math.max(0.05, d.score / best) }));

  return {
    dishes,
    meta: {
      ms: m.ms, grid: m.grid,
      regions: m.regions.length,
      foodRegions: m.regions.filter((r) => r.isFood).length,
      rejected: m.regions.filter((r) => !r.isFood).length,
      dropped: byFood.size - sorted.length,
    },
  };
}

/** Ask the worker to check every dependency the engine needs. */
export function runSelftest() {
  ensureWorker().postMessage({ type: 'selftest' });
}

export function clearModelCache() {
  const w = ensureWorker();
  w.postMessage({ type: 'clear-cache' });
}

/**
 * Run the full pipeline on one photo and return UI-ready items.
 * @param {Blob} blob
 * @returns {Promise<{items:Array, meta:object}>}
 */
export function analyzePhoto(blob) {
  if (!state.ready) return Promise.reject(new Error('模型尚未載入'));
  const w = ensureWorker();
  const fp = foodPrompts();
  const cp = containerPrompts();
  const flp = fillPrompts();

  return new Promise((resolve, reject) => {
    const off = onVision((m) => {
      if (m.type === 'result') { off(); resolve(shape(m, fp)); }
      else if (m.type === 'error') { off(); reject(new Error(m.message)); }
    });
    // The label text is already embedded in the worker; only the ids are needed
    // here, to map a winning index back to a container / fill level.
    w.postMessage({ type: 'analyze', blob, containerPrompts: cp, fillPrompts: flp });
  });
}

/** Turn raw worker scores into candidate foods + a starting portion guess. */
/**
 * Cosine similarity is not a probability -- SigLIP's calibrated sigmoid needs
 * logit_scale and logit_bias, which this model does not publish, and they are
 * not worth inventing. Ranking is unaffected, so the raw similarities are
 * rescaled across the returned candidates purely so the UI has something
 * comparable to show, and the UI calls it a relative score.
 */
function relativeScores(cands) {
  if (!cands.length) return cands;
  const hi = cands[0].score;
  const lo = cands[cands.length - 1].score;
  const span = hi - lo || 1;
  return cands.map((c, i) => ({ ...c, score: i === 0 ? 1 : Math.max(0.02, (c.score - lo) / span) }));
}

function shape(m, fp) {
  const table = promptFoods();  // the prompt list was built from these, in this
                                // order; foods() prepends the user's custom
                                // rows and would shift every index.
  let candidates = relativeScores(m.foods.map((x) => ({ food: table[x.i], score: x.score })).filter((c) => c.food));

  // VLM override: if its dish name matches a table row better than SigLIP's top
  // pick, promote that row to the front.
  let vlmNote = null;
  if (m.vlm?.food) {
    const hit = matchFood(m.vlm.food, table);
    if (hit) {
      vlmNote = `進階模型讀到「${m.vlm.food}」`;
      candidates = [{ food: hit, score: Math.max(0.9, candidates[0]?.score || 0), fromVlm: true }]
        .concat(candidates.filter((c) => c.food.id !== hit.id));
    } else {
      vlmNote = `進階模型讀到「${m.vlm.food}」，但資料庫沒有對應品項`;
    }
  }

  const pick = candidates[0]?.food;
  const base = defaultPortion(pick);
  const container = reconcileContainer(pick, m.vlm?.container ? mapContainer(m.vlm.container) : m.container?.id) || base.container;
  const servings = m.vlm?.count && m.vlm.count > 0 && m.vlm.count < 20 ? m.vlm.count : 1;

  return {
    candidates,
    portion: { container, fill: m.fill?.id || base.fill, servings: pick?.shape === 'unit' ? servings : 1 },
    meta: {
      ms: m.ms, device: m.device, engine: m.engine,
      containerScore: m.container?.score, fillScore: m.fill?.score,
      vlmNote, vlmRaw: m.vlm?.raw, vlmError: m.vlmError,
      promptCount: fp.length,
    },
  };
}

const CONTAINER_WORDS = {
  'rice bowl': 'rice_bowl', 'soup bowl': 'soup_bowl', 'noodle bowl': 'noodle_bowl',
  'small plate': 'small_plate', 'side plate': 'small_plate', 'dinner plate': 'plate',
  plate: 'plate', 'large platter': 'large_plate', platter: 'large_plate',
  'lunch box': 'lunchbox', bento: 'lunchbox', tray: 'tray',
  mug: 'mug', cup: 'cup_large', glass: 'glass', can: 'can_bottle', bottle: 'can_bottle',
  pieces: 'pieces', bowl: 'rice_bowl',
};

function mapContainer(text) {
  const t = String(text).toLowerCase();
  for (const [k, v] of Object.entries(CONTAINER_WORDS)) if (t.includes(k)) return v;
  return null;
}

/** Fuzzy match a free-text dish name onto a table row. */
export function matchFood(text, table = foods()) {
  const t = String(text).toLowerCase().replace(/[^a-z\u4e00-\u9fff ]/g, ' ').trim();
  if (!t) return null;
  let best = null, bestScore = 0;
  for (const f of table) {
    const hay = `${f.en} ${f.zh}`.toLowerCase();
    let s = 0;
    if (hay.includes(t) || t.includes(f.en.toLowerCase())) s = 1;
    else {
      const words = t.split(/\s+/).filter((w) => w.length > 2);
      const hit = words.filter((w) => hay.includes(w)).length;
      s = words.length ? hit / words.length : 0;
    }
    if (s > bestScore) { bestScore = s; best = f; }
  }
  return bestScore >= 0.5 ? best : null;
}
