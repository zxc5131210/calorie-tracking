/**
 * vision.worker.js — all on-device inference runs here, off the UI thread.
 *
 * Two-stage pipeline:
 *
 *   Stage 1 (always on, SigLIP zero-shot, ~200 MB)
 *     - food identity : scored against every row of the local food table
 *     - container type: which bowl / plate / cup the food sits in
 *     - fill level    : how full that container is
 *     SigLIP is a scoring model, so it cannot emit malformed output -- this
 *     stage is the floor the app can always stand on.
 *
 *   Stage 2 (optional VLM refine)
 *     A small instruct VLM is asked for a short structured line naming the dish
 *     and the container. It only ever *overrides* stage 1 when it parses
 *     cleanly; any failure degrades silently back to stage 1.
 *
 * Grams and calories are never asked of a model -- see nutrition.js.
 */

/* eslint-disable no-restricted-globals */

const CDN = [
  'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/+esm',
  'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1',
];

let T = null;           // the transformers module
let zeroShot = null;    // SigLIP pipeline
let vlm = null;         // optional VLM pipeline
let loadedVlmId = null;
let device = 'wasm';

const BASE_MODEL = 'Xenova/siglip-base-patch16-224';

const post = (msg, transfer) => self.postMessage(msg, transfer || []);
const progress = (phase, pct, detail) => post({ type: 'progress', phase, pct, detail });

async function loadLib() {
  if (T) return T;
  let lastErr;
  for (const url of CDN) {
    try {
      T = await import(/* @vite-ignore */ url);
      return T;
    } catch (e) { lastErr = e; }
  }
  throw new Error('無法載入推論函式庫：' + (lastErr?.message || lastErr));
}

async function detectDevice() {
  if (typeof navigator !== 'undefined' && navigator.gpu) {
    try {
      const a = await navigator.gpu.requestAdapter();
      if (a) return 'webgpu';
    } catch { /* fall through */ }
  }
  return 'wasm';
}

function progressCb(phase) {
  return (e) => {
    if (e.status === 'progress_total' && typeof e.progress === 'number') {
      progress(phase, e.progress, e.file || '');
    } else if (e.status === 'progress' && e.total) {
      progress(phase, (e.loaded / e.total) * 100, e.file || '');
    } else if (e.status === 'initiate') {
      progress(phase, null, e.file || '');
    }
  };
}

/* --------------------------------- init -------------------------------- */

async function init({ vlmId }) {
  await loadLib();
  device = await detectDevice();
  T.env.allowLocalModels = false;
  if ('useWasmCache' in T.env) T.env.useWasmCache = true;
  if (T.env.backends?.onnx?.wasm) T.env.backends.onnx.wasm.numThreads = 1; // no COEP on GitHub Pages

  if (!zeroShot) {
    progress('base', 0, BASE_MODEL);
    zeroShot = await T.pipeline('zero-shot-image-classification', BASE_MODEL, {
      device,
      dtype: device === 'webgpu' ? 'fp16' : 'q8',
      progress_callback: progressCb('base'),
    });
    progress('base', 100, '');
  }

  if (vlmId && vlmId !== 'none' && loadedVlmId !== vlmId) {
    try {
      if (vlm?.dispose) await vlm.dispose();
      vlm = null; loadedVlmId = null;
      progress('vlm', 0, vlmId);
      vlm = await T.pipeline('image-text-to-text', vlmId, {
        device,
        dtype: device === 'webgpu' ? 'q4f16' : 'q4',
        progress_callback: progressCb('vlm'),
      });
      loadedVlmId = vlmId;
      progress('vlm', 100, '');
    } catch (e) {
      vlm = null; loadedVlmId = null;
      post({ type: 'warn', message: `進階模型載入失敗，改用基礎引擎：${e.message || e}` });
    }
  } else if (vlmId === 'none' && vlm) {
    if (vlm.dispose) await vlm.dispose();
    vlm = null; loadedVlmId = null;
  }

  post({ type: 'ready', device, vlm: loadedVlmId });
}

/* ------------------------------- measuring ------------------------------ */

async function estimateSize(vlmId) {
  try {
    await loadLib();
    if (!T.ModelRegistry) return null;
    const dev = await detectDevice();
    const out = {};
    const pairs = [['base', 'zero-shot-image-classification', BASE_MODEL, dev === 'webgpu' ? 'fp16' : 'q8']];
    if (vlmId && vlmId !== 'none') pairs.push(['vlm', 'image-text-to-text', vlmId, dev === 'webgpu' ? 'q4f16' : 'q4']);
    for (const [key, task, id, dtype] of pairs) {
      const files = await T.ModelRegistry.get_pipeline_files(task, id, { dtype });
      const metas = await Promise.all(files.map((f) => T.ModelRegistry.get_file_metadata(id, f).catch(() => null)));
      out[key] = metas.reduce((s, m) => s + (m?.size || 0), 0);
    }
    return out;
  } catch { return null; }
}

/* -------------------------------- analyse ------------------------------- */

function topK(scores, k) {
  return [...scores].sort((a, b) => b.score - a.score).slice(0, k);
}

/** Lenient parse of the VLM's one-line answer. */
function parseVlm(text) {
  if (!text) return null;
  const jsonish = text.match(/\{[\s\S]*?\}/);
  if (jsonish) {
    try {
      const o = JSON.parse(jsonish[0].replace(/,\s*}/, '}'));
      return { food: o.food || o.dish || o.name, container: o.container, count: Number(o.count) || null, raw: text };
    } catch { /* fall through to line parsing */ }
  }
  const food = text.match(/(?:food|dish|name)\s*[:=]\s*([^\n;,]{2,60})/i);
  const cont = text.match(/container\s*[:=]\s*([^\n;,]{2,40})/i);
  const cnt = text.match(/count\s*[:=]\s*([\d.]+)/i);
  if (!food && !cont) return { food: text.trim().split('\n')[0].slice(0, 60), container: null, count: null, raw: text };
  return {
    food: food?.[1]?.trim() || null,
    container: cont?.[1]?.trim() || null,
    count: cnt ? Number(cnt[1]) : null,
    raw: text,
  };
}

const VLM_PROMPT =
  'Look at the food in this photo. Answer in exactly this format and nothing else:\n' +
  'food: <the single most prominent dish, in english, max 4 words>\n' +
  'container: <one of: rice bowl, soup bowl, noodle bowl, small plate, dinner plate, large platter, lunch box, tray, mug, cup, glass, can, pieces>\n' +
  'count: <how many servings or pieces are visible, a number>';

async function analyze({ blob, foodPrompts, containerPrompts, fillPrompts }) {
  if (!zeroShot) throw new Error('模型尚未載入');
  const t0 = performance.now();
  const img = await T.RawImage.fromBlob(blob);

  progress('infer', 10, '辨識食物種類');
  const foodRes = await zeroShot(img, foodPrompts);

  progress('infer', 55, '判斷盛裝容器');
  const contRes = await zeroShot(img, containerPrompts.map((c) => c.prompt));

  progress('infer', 80, '判斷盛裝比例');
  const fillRes = await zeroShot(img, fillPrompts.map((f) => f.prompt));

  const result = {
    type: 'result',
    ms: Math.round(performance.now() - t0),
    device,
    engine: loadedVlmId ? `siglip + ${loadedVlmId.split('/').pop()}` : 'siglip',
    // the pipeline returns labels in score order, so map label back to its index
    foods: topK(foodRes.map((r) => ({ i: foodPrompts.indexOf(r.label), score: r.score })), 6)
      .filter((x) => x.i >= 0),
    container: pickId(contRes, containerPrompts),
    fill: pickId(fillRes, fillPrompts),
    vlm: null,
  };

  if (vlm) {
    progress('infer', 90, '進階模型細修');
    try {
      const messages = [{ role: 'user', content: [{ type: 'image', image: img }, { type: 'text', text: VLM_PROMPT }] }];
      const out = await vlm(messages, { max_new_tokens: 72, do_sample: false });
      const text = extractText(out);
      result.vlm = parseVlm(text);
    } catch (e) {
      result.vlmError = String(e?.message || e);
    }
  }

  result.ms = Math.round(performance.now() - t0);
  post(result);
}

function pickId(res, defs) {
  const best = res.reduce((a, b) => (b.score > a.score ? b : a), res[0]);
  const def = defs.find((d) => d.prompt === best.label);
  return { id: def ? def.id : null, score: best.score };
}

function extractText(out) {
  if (typeof out === 'string') return out;
  if (Array.isArray(out)) {
    const first = out[0];
    if (typeof first === 'string') return first;
    const gen = first?.generated_text;
    if (typeof gen === 'string') return gen;
    if (Array.isArray(gen)) {
      const last = gen[gen.length - 1];
      const c = last?.content;
      if (typeof c === 'string') return c;
      if (Array.isArray(c)) return c.map((x) => x.text || '').join(' ');
    }
  }
  return String(out ?? '');
}

/* ------------------------------- dispatch ------------------------------- */

self.onmessage = async (ev) => {
  const { type, id, ...payload } = ev.data || {};
  try {
    if (type === 'init') await init(payload);
    else if (type === 'analyze') await analyze(payload);
    else if (type === 'size') post({ type: 'size', id, sizes: await estimateSize(payload.vlmId) });
    else if (type === 'clear-cache') {
      const names = await caches.keys();
      await Promise.all(names.filter((n) => /transformers|onnx|hf|wasm/i.test(n)).map((n) => caches.delete(n)));
      post({ type: 'cache-cleared' });
    }
  } catch (e) {
    post({ type: 'error', message: String(e?.message || e), stack: String(e?.stack || '') });
  }
};
