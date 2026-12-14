/**
 * vision.worker.js -- all on-device inference runs here, off the UI thread.
 *
 * Why this does NOT use the zero-shot-image-classification pipeline
 * -----------------------------------------------------------------
 * That pipeline re-runs the TEXT encoder over every candidate label on every
 * call. SigLIP's tokenizer pads to a fixed 64 tokens (model_max_length: 64), so
 * scoring 136 foods meant pushing 136 x 64 = 8704 tokens through a 12-layer,
 * 768-wide encoder in one batch -- per photo, three times over (foods, then
 * containers, then fill levels), plus three separate image encodes. On
 * single-threaded WASM that is minutes of compute and hundreds of MB of
 * activations, which is why recognising a photo took the tab down.
 *
 * Instead the encoders are used directly and split by lifetime:
 *
 *   text  (106 MB) runs ONCE at load time, in small chunks, and is disposed
 *                  immediately afterwards -- the label embeddings are all that
 *                  is kept, a few hundred KB of floats.
 *   image  (95 MB) stays resident and runs ONCE per photo.
 *
 * Scoring is then a dot product against the cached label matrix. Everything the
 * old code did per photo now happens once per session.
 *
 * On the score: SigLIP's calibrated probability needs logit_scale and
 * logit_bias, which this repo does not publish in config.json, so they are NOT
 * guessed. Cosine similarity is monotonic with that sigmoid, so the RANKING is
 * identical -- only the absolute number would differ, and the UI labels what it
 * shows as a relative score rather than a probability.
 *
 * Grams and calories are never asked of a model -- see nutrition.js.
 */

/* eslint-disable no-restricted-globals */

const CDN = [
  'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/+esm',
  'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1',
];

let T = null;           // the transformers module
let visionModel = null;    // SiglipVisionModel -- resident, one forward per photo
let processor = null;      // SiglipImageProcessor
let labelEmb = null;       // { food, container, fill } -> { mat: Float32Array, dim, n }
let embeddedKey = null;    // which label set labelEmb was built from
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
    /** Report progress for work that is compute, not download (label encoding). */
    note(phase, pct, detail) { emit(phase, pct, detail, {}); },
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

/* --------------------------- label embeddings --------------------------- */

/** Identity of a label set, so a scope change re-embeds and nothing else does. */
function labelSetKey(labels) {
  return ['food', 'container', 'fill', 'decoy']
    .map((k) => `${k}:${(labels[k] || []).length}:${(labels[k] || [])[0] || ''}`)
    .join('|');
}

/**
 * Download size of one sub-model, for the progress bar's fixed denominator.
 *
 * Asks about the exact file, not about "which files would a pipeline use" --
 * the latter answered with the combined 201 MB model and made the bar claim
 * 201 MB for a 95 MB encoder.
 */
const DTYPE_SUFFIX = { q8: '_quantized', fp16: '_fp16', q4: '_q4', q4f16: '_q4f16', uint8: '_uint8', fp32: '' };
async function modelBytes(which, dtype) {
  try {
    if (!T.ModelRegistry) return 0;
    const file = `onnx/${which}_model${DTYPE_SUFFIX[dtype] ?? ''}.onnx`;
    const meta = await T.ModelRegistry.get_file_metadata(BASE_MODEL, file);
    return meta?.size || 0;
  } catch { return 0; }
}

const l2normalise = (row) => {
  let s = 0;
  for (let i = 0; i < row.length; i++) s += row[i] * row[i];
  const n = Math.sqrt(s) || 1;
  for (let i = 0; i < row.length; i++) row[i] /= n;
  return row;
};

/**
 * Embed every label once, in small chunks, then drop the text model.
 *
 * Chunked because the tokenizer pads to 64 tokens: handing it all 136 food
 * prompts at once is a 136 x 64 batch, which is both the compute spike and the
 * activation spike that used to kill the tab. CHUNK keeps each forward small
 * enough to be unremarkable, at the cost of more (cheap) calls.
 */
async function embedLabels(labels, key, dtype, tracker, stale, onDownloaded) {
  const CHUNK = 8;
  const groups = ['food', 'container', 'fill', 'decoy'];
  const total = groups.reduce((t, g) => t + (labels[g] || []).length, 0) || 1;
  let encoded = 0;

  const [textModel, tokenizer] = await Promise.all([
    T.SiglipTextModel.from_pretrained(BASE_MODEL, {
      device, dtype, progress_callback: tracker.callback('text'),
    }),
    T.AutoTokenizer.from_pretrained(BASE_MODEL),
  ]);

  onDownloaded?.();   // download finished; what follows is compute, not bytes

  try {
    const out = {};
    for (const g of groups) {
      const list = labels[g] || [];
      const rows = [];
      let dim = 0;
      for (let i = 0; i < list.length; i += CHUNK) {
        if (stale()) return;
        const batch = list.slice(i, i + CHUNK);
        const inputs = tokenizer(batch, { padding: 'max_length', truncation: true });
        const res = await textModel(inputs);
        const t = res.pooler_output || res.text_embeds || res.last_hidden_state;
        if (!t) throw new Error(`文字編碼器沒有回傳可用的輸出（可用鍵：${Object.keys(res).join(',')}）`);
        dim = t.dims[t.dims.length - 1];
        const data = t.data;
        for (let b = 0; b < batch.length; b++) {
          rows.push(l2normalise(Float32Array.from(data.subarray(b * dim, (b + 1) * dim))));
        }
        encoded += batch.length;
        tracker.note('embed', (encoded / total) * 100, `已編碼 ${encoded}/${total} 個標籤`);
      }
      const mat = new Float32Array(rows.length * dim);
      rows.forEach((r, i) => mat.set(r, i * dim));
      out[g] = { mat, dim, n: rows.length };
    }
    labelEmb = out;
    embeddedKey = key;
  } finally {
    // 106 MB back before the user has even taken a photo.
    try { await textModel.dispose?.(); } catch { /* best effort */ }
  }
}

/** Cosine similarity of one image embedding against a cached label matrix. */
function scoreAgainst(imgVec, group) {
  const { mat, dim, n } = group;
  const scores = new Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    const off = i * dim;
    for (let d = 0; d < dim; d++) s += imgVec[d] * mat[off + d];
    scores[i] = s;
  }
  return scores;
}

/* --------------------------------- init -------------------------------- */

async function init({ vlmId, req, labels }) {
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
  const labelKey = labels ? labelSetKey(labels) : null;
  const wantsText = !!(labelKey && labelKey !== embeddedKey);
  // Downloading the text encoder and running it over the labels are two
  // different kinds of work with two different totals, so they get two step
  // numbers -- sharing one made the bar fill, reset and fill again.
  const steps = (visionModel ? 0 : 1) + (wantsText ? 2 : 0) + (wantsVlm ? 1 : 0) || 1;
  let stepNo = 0;

  // q8 on both devices, deliberately. The WebGPU path used to ask for fp16,
  // which for this model is 388 MB -- nearly double what the UI claimed and
  // enough resident memory to get a phone's tab reclaimed mid-load.
  const DTYPE = 'q8';

  // --- image encoder: stays resident, runs once per photo (95 MB) ---
  if (!visionModel) {
    tracker.beginStep('base', {
      index: ++stepNo, count: steps, label: '影像編碼器',
      expectedBytes: await modelBytes('vision', DTYPE),
    });
    if (stale()) return;
    const [vm, proc] = await Promise.all([
      T.SiglipVisionModel.from_pretrained(BASE_MODEL, {
        device, dtype: DTYPE, progress_callback: tracker.callback('base'),
      }),
      T.AutoProcessor.from_pretrained(BASE_MODEL),
    ]);
    if (stale()) { vm.dispose?.(); return; }
    visionModel = vm;
    processor = proc;
    tracker.completeStep('base');
  }

  // --- text encoder: runs once, then is thrown away (106 MB reclaimed) ---
  if (wantsText) {
    tracker.beginStep('text', {
      index: ++stepNo, count: steps, label: '標籤編碼器（下載一次）',
      expectedBytes: await modelBytes('text', DTYPE),
    });
    if (stale()) return;
    try {
      await embedLabels(labels, labelKey, DTYPE, tracker, () => stale(), () => {
        tracker.completeStep('text');
        tracker.beginStep('embed', { index: ++stepNo, count: steps, label: '編碼標籤文字' });
      });
      if (stale()) return;
      tracker.completeStep('embed');
    } catch (e) {
      if (stale()) return;
      post({ type: 'error', req, message: `標籤編碼失敗：${e.message || e}` });
      return;
    }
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

  // 5. What the base engine will actually download. Reported because this is
  //    where the earlier mismatch hid: the UI said 200 MB while the WebGPU path
  //    was fetching a 388 MB fp16 file. These are the two sub-models the engine
  //    loads now, NOT the combined pipeline model, which is a different number.
  if (lib) {
    const dtype = 'q8';
    const sizes = {};
    try {
      if (lib.ModelRegistry) {
        for (const which of ['vision', 'text']) {
          const meta = await lib.ModelRegistry
            .get_file_metadata(BASE_MODEL, `onnx/${which}_model${DTYPE_SUFFIX[dtype] ?? ''}.onnx`)
            .catch(() => null);
          sizes[which] = meta?.size || 0;
        }
      }
    } catch { /* informational only */ }
    const mb = (n) => `${(n / 1048576).toFixed(0)} MB`;
    steps.push({
      name: '基礎引擎下載量',
      detail: sizes.vision
        ? `影像 ${mb(sizes.vision)} + 文字 ${mb(sizes.text)}（文字編碼完即釋放）`
          + ` · dtype ${dtype} · 執行於 ${gpu.ok ? 'WebGPU' : '單執行緒 WASM'}`
        : `dtype ${dtype}（大小無法取得，需要 ModelRegistry） · 執行於 ${gpu.ok ? 'WebGPU' : '單執行緒 WASM'}`,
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

async function analyze({ blob, containerPrompts, fillPrompts }) {
  if (!visionModel || !labelEmb) throw new Error('模型尚未載入');
  const t0 = performance.now();

  step(15, '讀取照片');
  const img = await T.RawImage.fromBlob(blob);

  // ONE image forward for the whole photo. The old code ran the image encoder
  // three times (once per label set) and the text encoder 155 times.
  step(40, '影像編碼');
  const inputs = await processor(img);
  const out = await visionModel(inputs);
  const pooled = out.pooler_output || out.image_embeds || out.last_hidden_state;
  if (!pooled) throw new Error(`影像編碼器沒有回傳可用的輸出（可用鍵：${Object.keys(out).join(',')}）`);
  const dim = pooled.dims[pooled.dims.length - 1];
  const imgVec = l2normalise(Float32Array.from(pooled.data.subarray(0, dim)));

  step(70, '比對標籤');
  const foodScores = scoreAgainst(imgVec, labelEmb.food);
  const contScores = scoreAgainst(imgVec, labelEmb.container);
  const fillScores = scoreAgainst(imgVec, labelEmb.fill);

  const result = {
    type: 'result',
    device,
    engine: loadedVlmId ? `siglip + ${loadedVlmId.split('/').pop()}` : 'siglip',
    foods: topK(foodScores.map((score, i) => ({ i, score })), 6),
    container: pickBest(contScores, containerPrompts),
    fill: pickBest(fillScores, fillPrompts),
    vlm: null,
  };

  if (vlm) {
    step(90, '進階模型細修');
    try {
      const messages = [{ role: 'user', content: [{ type: 'image', image: img }, { type: 'text', text: VLM_PROMPT }] }];
      const o = await vlm(messages, { max_new_tokens: 72, do_sample: false });
      result.vlm = parseVlm(extractText(o));
    } catch (e) {
      result.vlmError = String(e?.message || e);
    }
  }

  result.ms = Math.round(performance.now() - t0);
  post(result);
}

/** Highest-scoring entry of a label group, mapped back to its id. */
function pickBest(scores, defs) {
  let bi = 0;
  for (let i = 1; i < scores.length; i++) if (scores[i] > scores[bi]) bi = i;
  return { id: defs[bi]?.id ?? null, score: scores[bi] ?? 0 };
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


/* ----------------------------- tile scanning ---------------------------- */

/**
 * Score overlapping crops of one photo so a tray of several dishes comes back as
 * several items instead of one guess.
 *
 * The whole-image pass cannot do this: on a real four-dish tray it answered
 * "a mixed plate of food" -- correct, but unusable. Cropping gives each dish a
 * region where it dominates the frame.
 *
 * Non-food regions are rejected by letting the decoy labels win rather than by
 * an absolute score threshold, which does not generalise: a brick-wall crop
 * still ranks SOME food first if food labels are all it is offered.
 */
async function scanTiles({ blob, grid = 3, overlap = 0.5, containerPrompts, fillPrompts }) {
  if (!visionModel || !labelEmb) throw new Error('模型尚未載入');
  const t0 = performance.now();

  const bmp = await createImageBitmap(blob);
  const W = bmp.width, H = bmp.height;
  const stepX = W / (grid + (grid - 1) * overlap);
  const stepY = H / (grid + (grid - 1) * overlap);
  const tileW = stepX * (1 + overlap);
  const tileH = stepY * (1 + overlap);

  const boxes = [];
  for (let gy = 0; gy < grid; gy++) {
    for (let gx = 0; gx < grid; gx++) {
      boxes.push({
        x: Math.round(gx * stepX), y: Math.round(gy * stepY),
        w: Math.round(Math.min(tileW, W - gx * stepX)),
        h: Math.round(Math.min(tileH, H - gy * stepY)),
        gx, gy,
      });
    }
  }

  const regions = [];
  for (let i = 0; i < boxes.length; i++) {
    const t = boxes[i];
    step(Math.round(10 + (80 * i) / boxes.length), `掃描區域 ${i + 1}/${boxes.length}`);
    const c = new OffscreenCanvas(t.w, t.h);
    c.getContext('2d').drawImage(bmp, t.x, t.y, t.w, t.h, 0, 0, t.w, t.h);
    const img = await T.RawImage.fromBlob(await c.convertToBlob({ type: 'image/jpeg', quality: 0.92 }));

    const out = await visionModel(await processor(img));
    const pooled = out.pooler_output || out.image_embeds || out.last_hidden_state;
    const dim = pooled.dims[pooled.dims.length - 1];
    const iv = l2normalise(Float32Array.from(pooled.data.subarray(0, dim)));

    const foodScores = scoreAgainst(iv, labelEmb.food);
    const decoyScores = labelEmb.decoy ? scoreAgainst(iv, labelEmb.decoy) : [-1];
    const bestDecoy = Math.max(...decoyScores);
    const ranked = topK(foodScores.map((score, k) => ({ i: k, score })), 3);

    regions.push({
      box: { x: t.x, y: t.y, w: t.w, h: t.h, gx: t.gx, gy: t.gy },
      foods: ranked,
      bestDecoy,
      // The decoy has to actually WIN, not merely come close: a dish photographed
      // on a wooden table legitimately scores some table similarity.
      isFood: ranked.length > 0 && ranked[0].score > bestDecoy,
      container: pickBest(scoreAgainst(iv, labelEmb.container), containerPrompts),
      fill: pickBest(scoreAgainst(iv, labelEmb.fill), fillPrompts),
    });
  }
  bmp.close?.();

  post({
    type: 'scan-result',
    ms: Math.round(performance.now() - t0),
    size: { w: W, h: H },
    grid, regions,
  });
}

/* ------------------------------- dispatch ------------------------------- */

self.onmessage = async (ev) => {
  const { type, ...payload } = ev.data || {};
  try {
    if (type === 'init') await init(payload);
    else if (type === 'analyze') await analyze(payload);
    else if (type === 'scan-tiles') await scanTiles(payload);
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
