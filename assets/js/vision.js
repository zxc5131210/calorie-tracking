/**
 * vision.js — recognition, via the Cloudflare proxy.
 *
 * This used to run SigLIP in a worker on the device. That path is gone: the
 * local model's single-photo answer for a four-dish tray was 「其他／綜合餐點」,
 * which is correct and useless, and the tiled workaround cost ~4 s on WASM and
 * still mislabelled stir-fried cabbage as kimchi. The remote model lists the
 * whole tray in one call. See README for what was removed and the trade-off.
 *
 * What did NOT change is the division of labour that the whole app is built on.
 * The model is asked only to name each dish and judge its container and fill
 * level. Grams come from the container geometry and calories from the per-100 g
 * table, exactly as before -- asking a language model for calories would swap
 * measured arithmetic for a guess.
 */

import { foods, reconcileContainer, defaultPortion } from './nutrition.js';
import { CLOUD_ENDPOINT, CLOUD_TOKEN, tokenInjected } from './cloud-config.js';

/**
 * Baked-in config is the default; an override saved in settings wins.
 *
 * The override exists so the app keeps working when the built-in token is
 * rotated, rate-limited, or simply absent in a local checkout, without needing
 * a rebuild to get going again.
 */
const cloud = {
  endpoint: CLOUD_ENDPOINT,
  token: tokenInjected() ? CLOUD_TOKEN : null,
};

/** Whether the current config came from the build or from the settings page. */
export const cloudSource = () => (cloud.token && cloud.token === CLOUD_TOKEN ? 'builtin' : cloud.token ? 'manual' : 'none');

export function setCloud({ endpoint, token }) {
  const e = (endpoint || '').trim();
  const t = (token || '').trim();
  cloud.endpoint = e || CLOUD_ENDPOINT;
  cloud.token = t || (tokenInjected() ? CLOUD_TOKEN : null);
}

export const cloudReady = () => !!(cloud.endpoint && cloud.token);
export const cloudEndpoint = () => cloud.endpoint;

const blobToBase64 = (blob) => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = () => res(String(r.result).split(',')[1]);
  r.onerror = () => rej(new Error('無法讀取照片'));
  r.readAsDataURL(blob);
});

/**
 * Recognise one photo.
 *
 * Every returned dish is matched back onto a row of foods.json, because that row
 * is where the nutrition comes from. A dish with no match is reported rather
 * than silently attached to a near-miss row whose numbers would then be applied
 * to the day's total.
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
    meta: { ms: data.ms, model: data.model, usage: data.usage, remaining: data.remaining },
  };
}

const byExactName = (zh) => foods().find((f) => f.zh === zh) || null;

/**
 * Prove the endpoint, CORS and token with a 1x1 pixel.
 *
 * Cheaper than a real photo by three orders of magnitude, and it exercises every
 * layer that can be misconfigured, so a green result here means the only thing
 * left to go wrong is recognition quality.
 */
export async function pingCloud({ timeoutMs = 45000 } = {}) {
  const c = document.createElement('canvas');
  c.width = 1; c.height = 1;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#888';
  ctx.fillRect(0, 0, 1, 1);
  const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.8));
  return analyzeRemote(blob, { catalog: ['白飯'], timeoutMs });
}

/**
 * Ask the service for per-100 g nutrition for dishes the table does not have.
 *
 * The same endpoint and token as recognition, so there is one thing to
 * configure and one quota to watch. Returns both what was accepted and what the
 * server rejected, because "the model answered but the numbers were impossible"
 * is a different problem from "the call failed" and the UI says so differently.
 */
export async function lookupFoods(names, { timeoutMs = 45000 } = {}) {
  if (!cloudReady()) throw new Error('尚未設定辨識服務');
  const list = [...new Set((names || []).map((n) => String(n || '').trim()).filter(Boolean))].slice(0, 8);
  if (!list.length) return { foods: [], rejected: [] };

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(cloud.endpoint, {
      method: 'POST',
      signal: ctl.signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cloud.token}` },
      body: JSON.stringify({ lookup: list }),
    });
    const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return {
      foods: data.foods || [],
      rejected: data.rejected || [],
      meta: { ms: data.ms, model: data.model, remaining: data.remaining },
    };
  } catch (e) {
    throw new Error(e.name === 'AbortError' ? '營養查詢逾時' : (e.message || String(e)));
  } finally {
    clearTimeout(timer);
  }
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
