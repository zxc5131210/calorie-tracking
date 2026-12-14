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

/**
 * Generation counter for engine loads.
 *
 * self.onmessage is async, so tapping a second model while the first is still
 * downloading used to run two init() calls concurrently -- and the second one's
 * first act was to dispose the pipeline the first was still loading, which
 * killed the download outright. Every load now takes a generation number and
 * drops its own progress events and its own result the moment a newer load has
 * started, so a superseded download can never touch shared state.
 */
let gen = 0;
let currentReq = null;     // echoed back on every event so the main thread can
                           // discard anything from a load it has moved on from
let hostChecked = false;   // weight host reachability is probed once per worker

const BASE_MODEL = 'Xenova/siglip-base-patch16-224';

const post = (msg, transfer) => self.postMessage(msg, transfer || []);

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

/* ------------------------------ progress ------------------------------- */

/**
 * Byte-accurate, monotonic progress for one load generation.
 *
 * The library emits two independent progress signals: a per-file `progress` and
 * (v4) an aggregate `progress_total`. Feeding both into one bar is what made it
 * jump -- the bar restarted from 0 on every file. A tracker locks onto whichever
 * signal it sees first and ignores the other for the rest of the load.
 */
function makeTracker(myGen) {
  const files = new Map();      // file -> { loaded, total }
  let useTotal = false;
  let step = 1, steps = 1, model = '';
  let expected = 0;             // byte total known BEFORE the step starts

  /**
   * No monotonic clamp here on purpose. Clamping kept the bar from ever moving
   * backwards, but it then pinned the percentage at an early high-water mark
   * and stopped agreeing with the byte readout beside it ("100% · 5.0 MB /
   * 6.0 MB"). A percentage that lies is worse than one that settles.
   *
   * Instead the denominator is fixed up front from ModelRegistry (see
   * expectedBytes), which makes the figure both exact and monotonic, since
   * `loaded` only ever grows. When that is unavailable the running sum of file
   * totals is used, which can still dip for the first moment while files
   * register -- accepted, because the alternative is a number that is wrong.
   */
  const emit = (phase, pct, detail, bytes) => {
    if (myGen !== gen) return;  // superseded: stay silent
    const p = pct == null ? null : Math.max(0, Math.min(100, pct));
    post({ type: 'progress', gen: myGen, req: currentReq, phase, pct: p, detail, step, steps, model, ...bytes });
  };

  return {
    /**
     * Start a new step. The bar legitimately restarts here -- a two-part load
     * (base model then VLM) cannot share one byte total. So the step number and
     * the model name travel with every event and the UI labels them, instead of
     * the bar silently dropping to zero with no explanation.
     */
    beginStep(phase, { index, count, label, expectedBytes: exp = 0 }) {
      files.clear(); useTotal = false;
      step = index; steps = count; model = label; expected = exp;
      emit(phase, 0, label, exp ? { loaded: 0, total: exp } : {});
    },
    /** Force the step to read 100%: cached files may never report their bytes. */
    completeStep(phase) {
      emit(phase, 100, model, expected ? { loaded: expected, total: expected } : {});
    },
    callback: (phase) => (e) => {
      if (myGen !== gen) return;

      if (e.status === 'progress_total') {
        useTotal = true;
        emit(phase, typeof e.progress === 'number' ? e.progress : null, e.file || '', {});
        return;
      }
      if (useTotal) return;       // an aggregate signal exists; ignore per-file

      if (e.status === 'initiate') files.set(e.file, { loaded: 0, total: 0 });
      else if (e.status === 'progress') files.set(e.file, { loaded: e.loaded || 0, total: e.total || 0 });
      else if (e.status === 'done') {
        const f = files.get(e.file);
        if (f && f.total) f.loaded = f.total;
      } else return;

      let loaded = 0, total = 0, done = 0, fracSum = 0;
      for (const f of files.values()) {
        loaded += f.loaded; total += f.total;
        if (f.total) fracSum += Math.min(1, f.loaded / f.total);
        if (f.total && f.loaded >= f.total) done += 1;
      }
      // Preferred: the fixed up-front total, so the figure only ever climbs.
      // Fallback (no ModelRegistry): average each file's own fraction rather
      // than dividing summed bytes by a summed total -- the summed total grows
      // as files register, which makes the ratio drop even though nothing went
      // backwards. Averaging fractions over a file count that is known from the
      // initiate events avoids that sawtooth.
      const pct = expected ? (loaded / expected) * 100
        : files.size ? (fracSum / files.size) * 100
          : null;
      emit(phase, pct, e.file || '',
        { loaded, total: expected || total, files: files.size, done });
    },
  };
}

/* --------------------------------- init -------------------------------- */

async function init({ vlmId, req }) {
  const myGen = ++gen;
  currentReq = req ?? myGen;
  const stale = () => myGen !== gen;
  const tracker = makeTracker(myGen);
  const done = (extra) => post({ type: 'ready', gen: myGen, req, device, vlm: loadedVlmId, ...extra });

  await loadLib();
  if (stale()) return;

  device = await detectDevice();
  T.env.allowLocalModels = false;
  if ('useWasmCache' in T.env) T.env.useWasmCache = true;
  if (T.env.backends?.onnx?.wasm) T.env.backends.onnx.wasm.numThreads = 1; // no COEP on GitHub Pages

  // Check the weight host before starting, so a blocked network produces one
  // clear sentence instead of an opaque fetch error from deep inside the
  // library. Probed once per worker; a cached model needs no network at all,
  // so this only gates the first load.
  if (!hostChecked) {
    hostChecked = true;
    const wh = await probe(WEIGHT_HOST.host + PROBE_PATH, 12000);
    if (!wh.ok) {
      post({
        type: 'error', req,
        message: `連不上 ${WEIGHT_HOST.label}（${wh.status ? 'HTTP ' + wh.status : wh.error}）。`
          + '模型權重只能從這裡下載，沒有可用的鏡像（其他鏡像的轉址不送 CORS 標頭，瀏覽器會擋）。'
          + '請換一個網路（例如手機熱點）再試，或在設定頁跑「連線自我檢測」看完整結果。',
      });
      return;
    }
  }

  const wantsVlm = !!(vlmId && vlmId !== 'none' && loadedVlmId !== vlmId);
  const steps = (zeroShot ? 0 : 1) + (wantsVlm ? 1 : 0) || 1;
  let stepNo = 0;

  if (!zeroShot) {
    // q8 on BOTH paths, deliberately. The WebGPU path used to ask for fp16,
    // which for this model is model_fp16.onnx at 388 MB -- nearly double what
    // the UI claimed and enough resident memory to get a phone's tab reclaimed
    // mid-load. model_quantized.onnx (q8) is 201 MB, which is what the UI says.
    // Using the same file for both devices also means switching device does not
    // trigger a second download.
    const dtype = 'q8';
    tracker.beginStep('base', {
      index: ++stepNo, count: steps, label: '基礎辨識模型',
      expectedBytes: await expectedBytes('zero-shot-image-classification', BASE_MODEL, dtype),
    });
    if (stale()) return;
    const next = await T.pipeline('zero-shot-image-classification', BASE_MODEL, {
      device, dtype, progress_callback: tracker.callback('base'),
    });
    if (stale()) { next.dispose?.(); return; }
    zeroShot = next;
    tracker.completeStep('base');
  }

  if (vlmId && vlmId !== 'none') {
    if (wantsVlm) {
      const dtype = device === 'webgpu' ? 'q4f16' : 'q4';
      tracker.beginStep('vlm', {
        index: ++stepNo, count: steps, label: vlmId.split('/').pop(),
        expectedBytes: await expectedBytes('image-text-to-text', vlmId, dtype),
      });
      if (stale()) return;
      try {
        // Load into a local first. The currently working engine is only torn
        // down once the replacement is actually in hand, so a failed or
        // superseded switch never leaves the app with no engine at all.
        const next = await T.pipeline('image-text-to-text', vlmId, {
          device, dtype, progress_callback: tracker.callback('vlm'),
        });
        if (stale()) { next.dispose?.(); return; }
        if (vlm?.dispose) await vlm.dispose();
        vlm = next;
        loadedVlmId = vlmId;
        tracker.completeStep('vlm');
      } catch (e) {
        if (stale()) return;
        post({ type: 'warn', gen: myGen, message: `進階模型載入失敗，改用基礎引擎：${e.message || e}` });
      }
    }
  } else if (vlm) {
    const old = vlm;
    vlm = null; loadedVlmId = null;
    if (old.dispose) await old.dispose();
  }

  if (stale()) return;
  done();
}

/* ------------------------------ diagnostics ----------------------------- */

/**
 * Where model weights come from.
 *
 * Only huggingface.co. A mirror was tried and dropped: hf-mirror.com answers
 * curl fine and even sends Access-Control-Allow-Origin on its final response,
 * but its FIRST hop is a 308 redirect with no CORS header, and CORS requires
 * every response in a redirect chain to carry one -- so a browser aborts at hop
 * one with a bare "Failed to fetch". Shipping it as a fallback would have been
 * a safety net that cannot catch anything.
 *
 * The weights are 210 MB for the base model alone, so self-hosting them in the
 * Pages repo is not an option either (GitHub caps a file at 100 MB). If this
 * host is blocked on a network, there is no in-app workaround and the app
 * should say so rather than retry something that cannot work.
 */
const WEIGHT_HOST = { host: 'https://huggingface.co/', label: 'huggingface.co' };
const PROBE_PATH = 'Xenova/siglip-base-patch16-224/resolve/main/config.json';

async function probe(url, timeoutMs = 15000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  const t0 = performance.now();
  try {
    const r = await fetch(url, { signal: ctl.signal, cache: 'no-store' });
    return { ok: r.ok, status: r.status, ms: Math.round(performance.now() - t0) };
  } catch (e) {
    return { ok: false, status: 0, ms: Math.round(performance.now() - t0), error: String(e?.name === 'AbortError' ? '逾時' : (e?.message || e)) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Check every dependency the engine needs, in the same context where it
 * actually fails (this worker), and report each one separately. Running this
 * is the only way to tell a blocked weight host from a blocked library CDN
 * from a browser that cannot do dynamic import in a worker at all.
 */
async function selftest() {
  const steps = [];

  // 1. The library itself -- a dynamic cross-origin import inside a module
  //    worker, which older Safari cannot do at all.
  let lib = null;
  for (const url of CDN) {
    const t0 = performance.now();
    try {
      lib = await import(/* @vite-ignore */ url);
      steps.push({ name: '推論函式庫', detail: url.replace('https://cdn.jsdelivr.net/npm/', ''), ok: true, ms: Math.round(performance.now() - t0) });
      break;
    } catch (e) {
      steps.push({ name: '推論函式庫', detail: url.replace('https://cdn.jsdelivr.net/npm/', ''), ok: false, error: String(e?.message || e), ms: Math.round(performance.now() - t0) });
    }
  }

  // 2. The weight host, probed directly from here -- the same origin, the same
  //    CORS rules and the same network path the real download will take.
  const wh = await probe(WEIGHT_HOST.host + PROBE_PATH);
  steps.push({ name: '權重來源', detail: WEIGHT_HOST.label, ok: wh.ok, status: wh.status, error: wh.error, ms: wh.ms });

  // 3. WebGPU, and what the adapter says it is.
  let gpu = { ok: false, detail: '無 navigator.gpu' };
  if (typeof navigator !== 'undefined' && navigator.gpu) {
    try {
      const a = await navigator.gpu.requestAdapter();
      gpu = a
        ? { ok: true, detail: a.info ? `${a.info.vendor || '?'} ${a.info.architecture || ''}`.trim() : '可用' }
        : { ok: false, detail: 'requestAdapter() 回傳 null' };
    } catch (e) {
      gpu = { ok: false, detail: String(e?.message || e) };
    }
  }
  steps.push({ name: 'WebGPU', detail: gpu.detail, ok: gpu.ok, soft: true });

  // 4. Cache Storage -- without it every visit re-downloads the weights.
  let cacheOk = false, cacheErr = '';
  try {
    const c = await caches.open('kcal-selftest');
    await c.put('/probe', new Response('x'));
    cacheOk = !!(await c.match('/probe'));
    await caches.delete('kcal-selftest');
  } catch (e) { cacheErr = String(e?.message || e); }
  steps.push({ name: '模型快取 (Cache Storage)', detail: cacheOk ? '可寫入' : cacheErr || '不可用', ok: cacheOk });

  // 5. What the base model load will actually ask for. Reported because this is
  //    where the earlier mismatch hid: the UI said 200 MB while the WebGPU path
  //    was fetching a 388 MB fp16 file.
  if (lib) {
    const dtype = 'q8';
    let bytes = 0;
    try {
      if (lib.ModelRegistry) {
        const files = await lib.ModelRegistry.get_pipeline_files('zero-shot-image-classification', BASE_MODEL, { dtype });
        const metas = await Promise.all(files.map((f) => lib.ModelRegistry.get_file_metadata(BASE_MODEL, f).catch(() => null)));
        bytes = metas.reduce((t, m) => t + (m?.size || 0), 0);
      }
    } catch { /* informational only */ }
    steps.push({
      name: '基礎模型下載量',
      detail: `dtype ${dtype}${bytes ? ` · ${(bytes / 1048576).toFixed(0)} MB` : '（無法取得，需要 ModelRegistry）'}`
        + ` · 執行於 ${gpu.ok ? 'WebGPU' : '單執行緒 WASM'}`,
      ok: true, soft: true,
    });
  }

  post({ type: 'selftest', steps, libOk: !!lib });
}

/* ------------------------------- measuring ------------------------------ */

/**
 * Total download size of one pipeline, asked for BEFORE the download starts.
 *
 * This is what makes the progress bar honest: with a fixed denominator the
 * percentage only ever climbs, whereas summing file totals as they register
 * means the denominator grows under you and the figure drops. Returns 0 when
 * ModelRegistry is unavailable (v3 fallback) or any lookup fails, and the
 * tracker falls back to the running sum.
 */
async function expectedBytes(task, id, dtype) {
  try {
    if (!T.ModelRegistry) return 0;
    const files = await T.ModelRegistry.get_pipeline_files(task, id, { dtype });
    const metas = await Promise.all(
      files.map((f) => T.ModelRegistry.get_file_metadata(id, f).catch(() => null)),
    );
    return metas.reduce((s, m) => s + (m?.size || 0), 0);
  } catch { return 0; }
}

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

/** Inference progress is a separate channel from download progress. */
const step = (pct, detail) => post({ type: 'infer', pct, detail });

async function analyze({ blob, foodPrompts, containerPrompts, fillPrompts }) {
  if (!zeroShot) throw new Error('模型尚未載入');
  const t0 = performance.now();
  const img = await T.RawImage.fromBlob(blob);

  step(10, '辨識食物種類');
  const foodRes = await zeroShot(img, foodPrompts);

  step(55, '判斷盛裝容器');
  const contRes = await zeroShot(img, containerPrompts.map((c) => c.prompt));

  step(80, '判斷盛裝比例');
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
    step(90, '進階模型細修');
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
    else if (type === 'selftest') await selftest();
    else if (type === 'clear-cache') {
      const names = await caches.keys();
      await Promise.all(names.filter((n) => /transformers|onnx|hf|wasm/i.test(n)).map((n) => caches.delete(n)));
      post({ type: 'cache-cleared' });
    }
  } catch (e) {
    // A superseded load that throws on the way down is not an error the user
    // needs to see -- a newer load is already running.
    if (type === 'init' && payload.req != null && payload.req !== gen) return;
    post({ type: 'error', req: payload.req, message: String(e?.message || e), stack: String(e?.stack || '') });
  }
};
