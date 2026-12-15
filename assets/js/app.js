/**
 * app.js — UI, routing and state.
 */

import * as db from './db.js';
import * as N from './nutrition.js';
import { analyzeRemote, lookupFoods, pingCloud, setCloud, cloudReady, cloudSource, cloudEndpoint, matchFood } from './vision.js';
import { barChart, stackedBar, rankList, emptyBox, ringDash } from './charts.js';
import { firebaseConfigured } from './firebase-config.js';

/* ------------------------------ utilities ------------------------------ */

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const bindsOf = (root) => Object.fromEntries($$('[data-bind]', root).map((el) => [el.dataset.bind, el]));
const startOfDay = (d = new Date()) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x.getTime(); };
const dayKey = (ts) => new Date(ts).toLocaleDateString('sv-SE'); // YYYY-MM-DD
const fmtMoney = (n) => `${S.profile.currency}${Math.round(n).toLocaleString('zh-TW')}`;
const fmtTime = (ts) => new Date(ts).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false });

/**
 * The header pill. With recognition remote there is no download to report, so
 * it shows whether the app can reach the service and what it is doing now.
 */
function setPill(state, text) {
  const pill = $('#engine-pill'), label = $('#engine-label');
  if (!pill || !label) return;
  pill.dataset.state = state;
  label.textContent = text;
}

function toast(msg, kind = '') {
  const host = $('#toasts');
  // Repeated identical errors used to stack until they covered the screen.
  const dup = [...host.children].find((c) => c.textContent === msg);
  if (dup) { dup.style.animation = 'none'; void dup.offsetWidth; dup.style.animation = ''; return; }
  while (host.children.length >= 3) host.firstElementChild.remove();
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  host.append(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .3s'; }, 2600);
  setTimeout(() => el.remove(), 3000);
}

function openSheet(title, html, onMount) {
  $('#sheet-title').textContent = title;
  $('#sheet-body').innerHTML = html;
  $('#sheet-root').hidden = false;
  onMount?.($('#sheet-body'));
}
const closeSheet = () => { $('#sheet-root').hidden = true; $('#sheet-body').innerHTML = ''; };

/* -------------------------------- state -------------------------------- */

const S = {
  route: 'today',
  profile: { ...N.DEFAULT_PROFILE },
  entries: [],
  statsRange: 30,
  logFilter: 'all',
  logQuery: '',
  scan: { blob: null, url: null, items: [], meta: null, busy: false, stream: null },
};

async function loadState() {
  S.profile = { ...N.DEFAULT_PROFILE, ...(await db.getKV('profile', {})) };
  N.setRecogniseScope(await db.getKV('recogniseScope', 'core'));
  // An override saved here wins over the token baked in at build time.
  setCloud(await db.getKV('cloud', {}));

  N.setCustomFoods(await db.getKV('customFoods', []));
  const theme = await db.getKV('theme', 'dark');
  document.body.dataset.theme = theme;
  await refreshEntries();
}

async function refreshEntries() {
  S.entries = await db.listEntries();
}

const targets = () => N.macroTargets(S.profile);

function dayTotals(ts = Date.now()) {
  const k = dayKey(ts);
  const rows = S.entries.filter((e) => dayKey(e.ts) === k);
  const meals = rows.filter((e) => e.type === 'meal');
  return {
    rows,
    kcal: meals.reduce((s, e) => s + (e.kcal || 0), 0),
    p: +meals.reduce((s, e) => s + (e.p || 0), 0).toFixed(1),
    c: +meals.reduce((s, e) => s + (e.c || 0), 0).toFixed(1),
    f: +meals.reduce((s, e) => s + (e.f || 0), 0).toFixed(1),
    spend: rows.reduce((s, e) => s + (e.amount || 0), 0),
  };
}

function seriesByDay(days) {
  const out = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(); d.setDate(d.getDate() - i);
    const k = dayKey(d.getTime());
    const rows = S.entries.filter((e) => dayKey(e.ts) === k);
    out.push({
      key: k,
      label: `${d.getMonth() + 1}/${d.getDate()}`,
      kcal: rows.filter((e) => e.type === 'meal').reduce((s, e) => s + (e.kcal || 0), 0),
      spend: rows.reduce((s, e) => s + (e.amount || 0), 0),
      p: rows.reduce((s, e) => s + (e.p || 0), 0),
      c: rows.reduce((s, e) => s + (e.c || 0), 0),
      f: rows.reduce((s, e) => s + (e.f || 0), 0),
    });
  }
  return out;
}

/* ------------------------------- routing ------------------------------- */

const RENDERERS = {};
const ROUTES = ['today', 'scan', 'log', 'stats', 'settings'];

/**
 * The route lives in location.hash.
 *
 * iOS evicts and reloads a tab under memory pressure, and returning from the
 * system photo picker with a loaded model in memory is a reliable way to
 * trigger it. Without this the reload dumped the user back on 今日 with
 * everything gone, which reads as "the app broke". Now a reload lands on the
 * same page, and handlePhoto's saved blob (see pendingScan) puts the photo back.
 */
function go(route, { push = true } = {}) {
  if (!ROUTES.includes(route)) route = 'today';
  // Leaving the page must release the camera; otherwise the indicator light
  // stays on and the stream keeps running in the background.
  if (S.route === 'scan' && route !== 'scan' && S.scan.stream) stopCamera();
  S.route = route;
  if (push && location.hash.slice(1) !== route) location.hash = route;
  $$('.tab').forEach((t) => t.classList.toggle('is-active', t.dataset.route === route));
  const tpl = $(`#tpl-${route}`);
  const view = $('#view');
  view.innerHTML = '';
  view.append(tpl.content.cloneNode(true));
  RENDERERS[route]?.(bindsOf(view), view);
  window.scrollTo({ top: 0, behavior: 'instant' });
}

window.addEventListener('hashchange', () => {
  const r = location.hash.slice(1);
  if (ROUTES.includes(r) && r !== S.route) go(r, { push: false });
});

/* ------------------------------ today page ----------------------------- */

RENDERERS.today = (b, root) => {
  const t = targets();
  const d = dayTotals();
  const ratio = t.kcal ? d.kcal / t.kcal : 0;

  b.dateLabel.textContent = new Date().toLocaleDateString('zh-TW', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });

  b.kcalNow.textContent = Math.round(d.kcal).toLocaleString();
  b.kcalTargetLabel.textContent = `/ ${t.kcal.toLocaleString()} kcal`;
  const remain = t.kcal - d.kcal;
  b.kcalRemain.textContent = remain >= 0 ? `還可以吃 ${Math.round(remain)} kcal` : `超出 ${Math.round(-remain)} kcal`;
  b.kcalRemain.classList.toggle('over', remain < 0);

  b.kcalRing.setAttribute('stroke-dasharray', ringDash(ratio));
  b.kcalRing.classList.toggle('over', ratio > 1);
  b.kcalRing.classList.toggle('near', ratio > 0.9 && ratio <= 1);

  b.macroBars.innerHTML = [
    ['p', '蛋白質', d.p, t.p],
    ['c', '碳水', d.c, t.c],
    ['f', '脂肪', d.f, t.f],
  ].map(([k, label, got, goal]) => `
    <div class="macro" data-k="${k}">
      <div class="m-top"><b>${label}</b><span>${Math.round(got)}/${goal}g</span></div>
      <div class="bar"><i style="width:${Math.min(100, (got / goal) * 100).toFixed(0)}%"></i></div>
    </div>`).join('');

  // money
  const dailyBudget = S.profile.budgetMonthly / 30;
  b.spendToday.textContent = fmtMoney(d.spend);
  b.spendBudget.textContent = `日均預算 ${fmtMoney(dailyBudget)}`;
  b.spendBar.style.width = `${Math.min(100, (d.spend / Math.max(1, dailyBudget)) * 100).toFixed(0)}%`;
  b.spendBar.style.background = d.spend > dailyBudget ? 'var(--danger)' : 'var(--accent)';

  const mStart = new Date(); mStart.setDate(1); mStart.setHours(0, 0, 0, 0);
  const monthRows = S.entries.filter((e) => e.ts >= mStart.getTime());
  const monthSpend = monthRows.reduce((s, e) => s + (e.amount || 0), 0);
  b.spendMonth.textContent = fmtMoney(monthSpend);
  b.spendMonthSub.textContent = `預算 ${fmtMoney(S.profile.budgetMonthly)} · 已用 ${((monthSpend / Math.max(1, S.profile.budgetMonthly)) * 100).toFixed(0)}%`;

  const s7 = seriesByDay(7).filter((x) => x.kcal > 0);
  b.kcalAvg7.textContent = s7.length ? `${Math.round(s7.reduce((a, x) => a + x.kcal, 0) / s7.length)} kcal` : '—';
  b.kcalAvg7Sub.textContent = s7.length ? `${s7.length} 天有紀錄 · 目標 ${t.kcal}` : '開始記錄後顯示';

  b.todayCount.textContent = d.rows.length ? `${d.rows.length} 筆` : '';
  b.todayList.innerHTML = d.rows.length ? d.rows.map(entryHTML).join('') : emptyBox('今天還沒有紀錄，拍張照開始吧', '🍽');
  wireEntryList(b.todayList);
  paintThumbs(b.todayList);

  b.chart14.innerHTML = barChart(seriesByDay(14).map((x) => ({ label: x.label, value: x.kcal })), t.kcal);

  root.addEventListener('click', (ev) => {
    const act = ev.target.closest('[data-act]')?.dataset.act;
    if (act === 'go-scan') go('scan');
    if (act === 'quick-meal') manualMealSheet();
    if (act === 'quick-expense') expenseSheet();
  });
};

function entryHTML(e) {
  if (e.type === 'expense') {
    const cat = N.EXPENSE_CATS.find((c) => c.id === e.cat) || N.EXPENSE_CATS[5];
    return `<div class="entry" data-id="${e.id}" data-open="${e.id}">
      <div class="entry-thumb">${cat.ico}</div>
      <div class="entry-main"><b>${esc(e.title || cat.zh)}</b><small>${fmtTime(e.ts)} · ${cat.zh}${e.note ? ` · ${esc(e.note)}` : ''}</small></div>
      <div class="entry-right"><b>${fmtMoney(e.amount || 0)}</b><small>支出</small></div>
      <button class="icon-btn entry-del" data-del="${e.id}" aria-label="刪除">✕</button>
    </div>`;
  }
  const names = (e.items || []).map((i) => i.name).join('、');
  return `<div class="entry" data-id="${e.id}" data-open="${e.id}">
    <div class="entry-thumb" data-thumb="${e.id}"><img alt="" loading="lazy" hidden><i>${e.source === 'ai' ? '📷' : '🍱'}</i></div>
    <div class="entry-main"><b>${esc(e.title || names || '一餐')}</b><small>${fmtTime(e.ts)} · ${esc(names) || '—'}${e.amount ? ` · ${fmtMoney(e.amount)}` : ''}</small></div>
    <div class="entry-right"><b>${Math.round(e.kcal || 0)}</b><small>kcal</small></div>
    <button class="icon-btn entry-del" data-del="${e.id}" aria-label="刪除">✕</button>
  </div>`;
}

/**
 * Object URLs created for thumbnails, revoked on the next paint.
 *
 * Without this every filter keystroke leaks another set of blob URLs, and a meal
 * photo is around 100 KB -- invisible until the tab is holding hundreds of
 * megabytes.
 */
let thumbUrls = [];

function releaseThumbs() {
  thumbUrls.forEach((u) => URL.revokeObjectURL(u));
  thumbUrls = [];
}

/**
 * Swap the placeholder icon for the real photo, where there is one.
 *
 * Photos are per-device, so a record synced from another phone has none. The
 * icon is the markup's default and the image is layered on top, which means the
 * missing case renders correctly without needing an onerror fallback.
 */
async function paintThumbs(root) {
  releaseThumbs();
  const slots = $$('[data-thumb]', root);
  if (!slots.length) return;
  let have;
  try { have = await db.photoIds(); } catch { return; }
  for (const slot of slots) {
    const id = slot.dataset.thumb;
    if (!have.has(id)) continue;
    try {
      const blob = await db.getPhoto(id);
      // isConnected: the list may have been repainted while this was awaiting.
      if (!blob || !slot.isConnected) continue;
      const img = slot.querySelector('img');
      if (!img) continue;
      const url = URL.createObjectURL(blob);
      thumbUrls.push(url);
      // Only attributes change, never the structure. Replacing innerHTML here
      // detached whatever the user's finger was already on, so a tap that
      // landed between touchstart and click lost its [data-open] ancestor and
      // did nothing -- which is the other half of "I have to tap twice".
      img.src = url;
      img.hidden = false;
      slot.classList.add('has-img');
    } catch { /* one unreadable photo must not stop the rest */ }
  }
}

function wireEntryList(el) {
  el.addEventListener('click', async (ev) => {
    const del = ev.target.closest('[data-del]')?.dataset.del;
    if (del) {
      if (!confirm('刪除這筆紀錄？')) return;
      await db.deleteEntry(del);
      await refreshEntries();
      toast('已刪除', 'ok');
      go(S.route);
      return;
    }
    // Anywhere else on the row opens it. Read after the delete button so ✕ does
    // not also open the record it just deleted.
    const open = ev.target.closest('[data-open]')?.dataset.open;
    if (open) entrySheet(open);
  });
}

/* ------------------------------- scan page ----------------------------- */

RENDERERS.scan = (b, root) => {
  const fileInput = b.fileInput;
  const dz = b.dropzone;

  root.addEventListener('click', async (ev) => {
    const act = ev.target.closest('[data-act]')?.dataset.act;
    if (act === 'pick') fileInput.click();
    if (act === 'camera') startCamera(b);
    if (act === 'reanalyze') await runAnalysis(b);
    if (act === 'add-item') addItemSheet(b);
    if (act === 'save-meal') await saveMealSheet();
  });

  fileInput.addEventListener('change', () => { if (fileInput.files[0]) handlePhoto(fileInput.files[0], b); });

  dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('is-over'); });
  dz.addEventListener('dragleave', () => dz.classList.remove('is-over'));
  dz.addEventListener('drop', (e) => {
    e.preventDefault(); dz.classList.remove('is-over');
    const f = e.dataTransfer.files[0];
    if (f?.type.startsWith('image/')) handlePhoto(f, b);
  });

  if (S.scan.url) showPreview(b);
  if (S.scan.items.length) renderResults(b);
};

/** Swap the dropzone over to photo-frame mode and reveal the re-run button. */
function showPreview(b) {
  b.preview.src = S.scan.url;
  b.preview.hidden = false;
  b.dropzone.classList.add('has-img');
  if (b.reanalyzeBtn) b.reanalyzeBtn.hidden = false;
}

/* --------------------------- photo -> analysis -------------------------- */

async function handlePhoto(file, b) {
  let blob;
  try {
    blob = await fitPhoto(file);
  } catch (e) {
    toast(`無法讀取這張照片：${e.message || e}`, 'err');
    return;
  }
  if (S.scan.url) URL.revokeObjectURL(S.scan.url);
  S.scan.blob = blob;
  S.scan.url = URL.createObjectURL(blob);
  S.scan.items = [];
  showPreview(b);

  // Park the photo where a reload can find it. Returning from the iOS photo
  // picker can cost the page its whole JS state; without this the user comes
  // back to an empty dropzone and has to pick the photo again.
  db.setKV('pendingScan', { blob, ts: Date.now() }).catch(() => {});

  await runAnalysis(b);
}

/** Put back a photo that was picked before the page was reloaded. */
async function restorePendingScan() {
  try {
    const p = await db.getKV('pendingScan', null);
    if (!p?.blob) return false;
    // Anything older than a few hours is stale; a reload happens immediately.
    if (Date.now() - (p.ts || 0) > 6 * 3600e3) { await db.setKV('pendingScan', null); return false; }
    S.scan.blob = p.blob;
    S.scan.url = URL.createObjectURL(p.blob);
    S.scan.items = [];
    return true;
  } catch { return false; }
}

/**
 * Recognise the photo.
 *
 * The model is asked only to name each dish and judge its container and fill.
 * Grams still come from the container geometry and calories from foods.json, so
 * the calibrated arithmetic is untouched -- a model that returned calories
 * would be guessing at the one part of this app that is actually measured.
 */
async function runAnalysis(b) {
  if (!S.scan.blob) { toast('請先選一張照片', 'err'); return; }
  if (!cloudReady()) { toast('辨識服務尚未設定，請到設定頁填入 token', 'err'); return; }
  const bb = bindsOf($('#view'));
  bb.resultCard.hidden = false;
  bb.candidates.innerHTML = `<div class="empty"><span class="e-ico">☁</span>辨識中…</div>`;
  bb.portion.innerHTML = ''; bb.totals.innerHTML = '';
  setPill('busy', '辨識中…');
  try {
    let { dishes, unmatched, meta } = await analyzeRemote(S.scan.blob);

    // Dishes the table does not have: ask the service for per-100 g figures and
    // add them, rather than dropping the dish. Those figures are ESTIMATES --
    // flagged on the row, on the card and in settings -- which is a deliberate
    // relaxation of this app's rule that nutrition only ever comes from the
    // measured table. Without it, an unlisted dish silently contributes zero to
    // the day, which is a worse error than a labelled estimate.
    let learned = [];
    let rejected = [];
    if (unmatched.length) {
      bb.candidates.innerHTML = `<div class="empty"><span class="e-ico">☁</span>`
        + `查詢「${esc(unmatched.join('、'))}」的營養值…</div>`;
      try {
        const got = await lookupFoods(unmatched);
        rejected = got.rejected || [];
        const made = (got.foods || []).map((f) => N.makeEstimatedFood(f));
        if (made.length) {
          N.setCustomFoods([...made, ...N.customFoods()]);
          await db.setKV('customFoods', N.customFoods());
          learned = made;
          dishes = dishes.concat(made.map((food) => ({
            food,
            score: 1,
            remoteName: food.zh,
            note: food.estNote,
            container: N.defaultPortion(food).container,
            fill: N.defaultPortion(food).fill,
            servings: 1,
          })));
          unmatched = unmatched.filter((n) => !made.some((f) => f.zh === n));
        }
      } catch (e) {
        // A failed lookup must not lose the dishes that DID match.
        rejected = [{ name: unmatched.join('、'), why: e.message }];
      }
    }

    if (!dishes.length) {
      setPill('ready', '就緒');
      bb.candidates.innerHTML = emptyBox(
        unmatched.length
          ? `讀到「${esc(unmatched.join('、'))}」，但資料庫沒有對應品項。可以在「再加一項」裡自己新增。`
          : '沒有辨識到食物，試試拍清楚一點或手動新增', '☁');
      return;
    }
    S.scan.items = dishes.map((d) => ({
      food: d.food,
      score: 1,
      remoteName: d.remoteName,
      note: d.note,
      portion: { container: d.container, fill: d.fill, servings: d.servings },
      alternatives: [{ food: d.food, score: 1 }],
    }));
    const usage = meta.usage?.input ? `，用掉 ${meta.usage.input}+${meta.usage.output} tokens` : '';
    const left = meta.remaining != null ? `今天還可以辨識 ${meta.remaining} 次。` : '';
    const learnedNote = learned.length
      ? `<br>資料庫原本沒有「${esc(learned.map((f) => f.zh).join('、'))}」，已查詢並加入 —— `
        + `<b style="color:var(--warn)">這些營養值是 AI 估計，不是查表值</b>，`
        + `請對照實際狀況調整，可在設定 → 我的品項刪除。`
      : '';
    const rejectedNote = rejected.length
      ? `<br><b style="color:var(--danger)">${esc(rejected.map((x) => x.name).join('、'))} 查不到可信的營養值</b>`
        + `（${esc(rejected.map((x) => x.why).join('；'))}），沒有加入。`
      : '';
    S.scan.meta = {
      ms: meta.ms,
      device: '雲端',
      engine: meta.model || 'cloud',
      scanNote: `辨識出 ${dishes.length} 道菜${usage}。${left}`
        + (unmatched.length ? `另外讀到「${esc(unmatched.join('、'))}」但資料庫沒有對應品項，沒有列入 —— 硬套相近品項會把錯的營養值算進去。` : '')
        + '分量與熱量仍由本機的容器幾何與營養表計算，模型只負責認菜。'
        + learnedNote
        + rejectedNote
        + dishes.filter((d) => d.note).map((d) => `<br>· ${esc(d.food.zh)}：${esc(d.note)}`).join(''),
    };
    setPill('ready', '就緒');
    renderResults(bindsOf($('#view')));
  } catch (e) {
    setPill('error', '辨識失敗');
    bb.candidates.innerHTML = emptyBox(`辨識失敗：${e.message}`, '⚠');
    toast(`辨識失敗：${e.message}`, 'err');
  }
  void b;
}

function renderResults(b) {
  const m = S.scan.meta || {};
  b.resultCard.hidden = false;
  const where = m.device === 'webgpu' ? 'WebGPU' : m.device === 'wasm' ? 'CPU' : (m.device || '');
  b.inferMeta.textContent = m.ms ? `${m.ms} ms · ${where} · ${m.engine || ''}` : '';
  b.candidates.innerHTML = '';
  b.portion.innerHTML = S.scan.items.map((it, idx) => itemBlockHTML(it, idx)).join('');
  wireItemBlocks(b);
  paintTotals(b);
  if (m.scanNote) {
    // scanNote is assembled AS HTML -- it carries <br> between per-dish notes
    // and <b> on the warnings -- so it is inserted raw. Every value
    // interpolated into it, including anything the model returned, is passed
    // through esc() at the point it is added. Escaping here instead printed the
    // tags as text, which is what the user saw.
    b.candidates.innerHTML = `<p class="hint" style="margin:0">${m.scanNote}</p>`;
  } else if (m.vlmNote) {
    b.candidates.innerHTML = `<p class="hint" style="margin:0">${esc(m.vlmNote)}${m.vlmError ? ` · 進階模型錯誤：${esc(m.vlmError)}` : ''}</p>`;
  } else if (m.vlmError) {
    b.candidates.innerHTML = `<p class="hint" style="margin:0">進階模型未參與：${esc(m.vlmError)}</p>`;
  }
}

function itemBlockHTML(it, idx) {
  const { grams, basis } = N.estimateGrams(it.food, it.portion);
  const mac = N.macrosFor(it.food, grams);
  const containers = Object.entries(N.CONTAINERS);
  return `<div class="item-block" data-idx="${idx}">
    <div class="item-head">
      <b>${esc(it.food.zh)}</b>
      <span style="display:flex;gap:8px;align-items:center">
        <span class="conf" title="相對分數：候選之間的餘弦相似度排名，不是機率">相對 ${(it.score * 100).toFixed(0)}</span>
        ${S.scan.items.length > 1 ? `<button class="icon-btn" data-remove="${idx}" aria-label="移除">✕</button>` : ''}
      </span>
    </div>
    <div class="field">
      <label>品項（辨識錯了就改這裡）</label>
      <button type="button" class="input picker-trigger" data-pickfood="${idx}">
        <span>${esc(it.food.zh)}${it.food.estimated ? ' <span class="est-tag">AI 估計</span>' : ''}</span>
        <span class="muted">搜尋／更換 ▾</span>
      </button>
    </div>
    <div class="form-grid">
      <div class="field">
        <label>盛裝容器</label>
        <select class="input" data-container="${idx}">
          ${containers.map(([id, c]) => `<option value="${id}" ${id === it.portion.container ? 'selected' : ''}>${esc(c.zh)}${c.ml ? ` ${c.ml}ml` : ''}</option>`).join('')}
        </select>
      </div>
      <div class="field">
        <label>盛裝比例</label>
        <select class="input" data-fill="${idx}">
          ${N.FILLS.map((f) => `<option value="${f.id}" ${f.id === it.portion.fill ? 'selected' : ''}>${esc(f.zh)}</option>`).join('')}
        </select>
      </div>
    </div>
    <div class="slider-row">
      <label>份數</label>
      <input type="range" min="0.25" max="5" step="0.25" value="${it.portion.servings}" data-serv="${idx}">
      <span class="gram-out" data-servout="${idx}">${it.portion.servings} 份</span>
    </div>
    <div class="slider-row">
      <label>重量</label>
      <input type="range" min="10" max="1200" step="5" value="${grams}" data-grams="${idx}">
      <span class="gram-out" data-gramout="${idx}">${grams} g</span>
    </div>
    <div class="kcal-row">
      <label for="kcal-${idx}">熱量</label>
      <input class="input kcal-input" id="kcal-${idx}" type="number" inputmode="numeric" min="0" max="9000"
             data-kcal="${idx}" value="${it.manualKcal ?? mac.kcal}">
      <span class="muted" style="font-size:.8rem">kcal</span>
      <button class="btn btn-ghost btn-sm" data-kcalreset="${idx}"${it.manualKcal == null ? ' hidden' : ''}>↺ 用估算值</button>
    </div>
    <p class="hint" style="margin:0" data-basis="${idx}">${basisHTML(it, mac)}</p>
  </div>`;
}

/**
 * Point one scan item at a different food.
 *
 * The portion resets to that food's default because the old container and fill
 * were judged for a different dish, and both manual overrides are dropped --
 * they described the previous food's numbers and would otherwise carry over
 * silently onto the new one. Servings survives, since "two of them" stays true
 * whatever the dish turns out to be.
 */
function setItemFood(idx, food, b) {
  const it = S.scan.items[idx];
  if (!food || food.id === it.food.id) return;
  it.food = food;
  it.portion = { ...N.defaultPortion(food), servings: it.portion.servings };
  it.manualGrams = null;
  it.manualKcal = null;
  renderResults(b);
}

/**
 * Search, pick, or create the food for one recognised dish.
 *
 * A sheet rather than an inline control: the item card already carries
 * container, fill, servings, weight and calories, and a search box plus a 564
 * row list does not fit under them. It also lets the recognition candidates sit
 * at the top, which is the one-tap case the select used to serve.
 */
function foodPickerSheet(idx, b) {
  const it = S.scan.items[idx];
  const alts = (it.alternatives || []).filter((x) => x.food);

  openSheet('選擇品項', `
    ${alts.length > 1 ? `<div class="field"><label>辨識候選</label><div class="cand-chips">${
      alts.map((x) => `<button type="button" class="chip-pick${x.food.id === it.food.id ? ' is-sel' : ''}" data-alt="${x.food.id}">${esc(x.food.zh)}</button>`).join('')
    }</div></div>` : ''}
    ${pickerHTML('fp')}
    ${customFoodHTML('fp')}`, () => {
    mountPicker('fp', {
      selectedId: it.food.id,
      autoSelect: false,
      onPick: (food) => { setItemFood(idx, food, b); closeSheet(); },
    });

    $$('[data-alt]').forEach((btn) => btn.addEventListener('click', () => {
      setItemFood(idx, N.getFood(btn.dataset.alt), b);
      closeSheet();
    }));

    // Typing a name that matches nothing is the moment to offer creating it, so
    // the query is carried into the new-item form instead of being retyped.
    const q = $('#fp-q');
    q.addEventListener('input', () => {
      const v = q.value.trim();
      const none = !!$('.picker-empty', $('#fp-list'));
      if (none && v) {
        $('#fp-cf').open = true;
        if (!$('#fp-cf-name').value.trim()) $('#fp-cf-name').value = v;
      }
    });

    mountCustomFood('fp', (food) => {
      setItemFood(idx, food, b);
      closeSheet();
    });
    q.focus();
  });
}

function wireItemBlocks(b) {
  const rerenderItem = (idx) => {
    const blocks = $$('.item-block', b.portion);
    const el = blocks[idx];
    if (!el) return;
    const it = S.scan.items[idx];
    const tmp = document.createElement('div');
    tmp.innerHTML = itemBlockHTML(it, idx);
    el.replaceWith(tmp.firstElementChild);
    wireItemBlocks(b);
    paintTotals(b);
  };

  b.portion.onchange = (ev) => {
    const t = ev.target;
    // The food itself is no longer a select; it goes through foodPickerSheet.
    const idx = Number(t.dataset.container ?? t.dataset.fill ?? -1);
    if (idx < 0) return;
    const it = S.scan.items[idx];
    if (t.dataset.container) { it.portion.container = t.value; it.manualGrams = null; }
    if (t.dataset.fill) { it.portion.fill = t.value; it.manualGrams = null; }
    it.manualKcal = null;
    rerenderItem(idx);
  };

  b.portion.oninput = (ev) => {
    const t = ev.target;
    if (t.dataset.serv !== undefined) {
      const idx = Number(t.dataset.serv);
      S.scan.items[idx].portion.servings = Number(t.value);
      S.scan.items[idx].manualGrams = null;
      S.scan.items[idx].manualKcal = null;
      $(`[data-servout="${idx}"]`, b.portion).textContent = `${t.value} 份`;
      syncGrams(idx, b);
    }
    if (t.dataset.kcal !== undefined) {
      const idx = Number(t.dataset.kcal);
      const v = Number(t.value);
      // An empty box means "being typed into", not "use the estimate". Treating
      // it as the latter wrote the estimate straight back after every clear, so
      // the field could not actually be emptied to type a new number. The
      // estimate is restored on blur instead, in the focusout handler below.
      S.scan.items[idx].manualKcal = t.value === '' || !Number.isFinite(v) ? null : Math.max(0, Math.min(9000, v));
      paintBasis(idx, b);
      paintTotals(b);
    }
    if (t.dataset.grams !== undefined) {
      const idx = Number(t.dataset.grams);
      // Driving the weight again puts the user back on the computed path, so a
      // previous hand-typed figure is dropped rather than left sitting there
      // ignoring the slider.
      S.scan.items[idx].manualKcal = null;
      S.scan.items[idx].manualGrams = Number(t.value);
      $(`[data-gramout="${idx}"]`, b.portion).textContent = `${t.value} g`;
      paintBasis(idx, b);
      paintTotals(b);
    }
  };

  // Leaving an empty calorie box falls back to the estimate. Bound with capture
  // because focusout does not bubble in every engine.
  b.portion.addEventListener('focusout', (ev) => {
    const t = ev.target;
    if (t?.dataset?.kcal === undefined) return;
    const idx = Number(t.dataset.kcal);
    if (t.value.trim() === '' || !Number.isFinite(Number(t.value))) {
      S.scan.items[idx].manualKcal = null;
      t.value = N.macrosFor(S.scan.items[idx].food, gramsOf(S.scan.items[idx])).kcal;
      paintBasis(idx, b);
      paintTotals(b);
    }
  });

  b.portion.onclick = (ev) => {
    const pf = ev.target.closest('[data-pickfood]');
    if (pf) { foodPickerSheet(Number(pf.dataset.pickfood), b); return; }
    const rst = ev.target.closest('[data-kcalreset]');
    if (rst) {
      const idx = Number(rst.dataset.kcalreset);
      S.scan.items[idx].manualKcal = null;
      paintBasis(idx, b);
      paintTotals(b);
      return;
    }
    const r = ev.target.closest('[data-remove]');
    if (!r) return;
    S.scan.items.splice(Number(r.dataset.remove), 1);
    renderResults(b);
  };
}

const gramsOf = (it) => it.manualGrams ?? N.estimateGrams(it.food, it.portion).grams;

/**
 * Nutrition for one item, honouring a hand-typed calorie override.
 *
 * When kcal is overridden the macros scale by the same ratio, so the
 * protein/carb/fat split stays proportional instead of silently contradicting
 * the number on screen. A food with no macros (kcal 0) scales to nothing rather
 * than dividing by zero.
 */
function macrosOf(it) {
  const mac = N.macrosFor(it.food, gramsOf(it));
  if (it.manualKcal == null) return mac;
  const k = mac.kcal > 0 ? it.manualKcal / mac.kcal : 0;
  return {
    kcal: it.manualKcal,
    p: +(mac.p * k).toFixed(1),
    c: +(mac.c * k).toFixed(1),
    f: +(mac.f * k).toFixed(1),
  };
}

function syncGrams(idx, b) {
  const it = S.scan.items[idx];
  const g = N.estimateGrams(it.food, it.portion).grams;
  const slider = $(`[data-grams="${idx}"]`, b.portion);
  if (slider) slider.value = g;
  $(`[data-gramout="${idx}"]`, b.portion).textContent = `${g} g`;
  paintBasis(idx, b);
  paintTotals(b);
}

/**
 * The line under the calorie box, which has to say where the number came from.
 *
 * An overridden figure is called out explicitly: once it is typed in, nothing
 * else on the card explains why the calories stopped following the weight, and
 * leaving that unexplained is how a tracker starts looking broken.
 */
function basisHTML(it, mac) {
  if (it.manualKcal != null) {
    return `<b style="color:var(--warn)">手動填寫的熱量</b> —— 不隨重量變動，按「↺ 用估算值」可回到 ${mac.kcal} kcal。`;
  }
  const basis = it.manualGrams ? '手動調整重量' : N.estimateGrams(it.food, it.portion).basis;
  const est = it.food?.estimated ? '，營養值為 AI 估計' : '';
  return `估算依據：${esc(basis)}${est} → <b>${mac.kcal} kcal</b>`;
}

function paintBasis(idx, b) {
  const it = S.scan.items[idx];
  const computed = N.macrosFor(it.food, gramsOf(it));
  const el = $(`[data-basis="${idx}"]`, b.portion);
  if (el) el.innerHTML = basisHTML(it, computed);
  // Never write into the box the user is in. This is the whole reason clearing
  // it used to be impossible: the repaint put the estimate back on the very
  // keystroke that emptied it.
  const box = $(`[data-kcal="${idx}"]`, b.portion);
  if (box && it.manualKcal == null && box !== document.activeElement) box.value = computed.kcal;
  const reset = $(`[data-kcalreset="${idx}"]`, b.portion);
  if (reset) reset.hidden = it.manualKcal == null;
}

function currentItems() {
  return S.scan.items.map((it) => {
    const grams = gramsOf(it);
    const mac = macrosOf(it);
    return {
      foodId: it.food.id,
      name: it.food.zh,
      grams,
      ...mac,
      manualKcal: it.manualKcal ?? null,
      estimated: !!it.food.estimated,
      portion: { ...it.portion },
    };
  });
}

function paintTotals(b) {
  const items = currentItems();
  const sum = N.sumItems(items);
  const t = targets();
  b.totals.innerHTML = `
    <span class="t-kcal">${sum.kcal} <small style="font-size:.9rem;font-weight:600">kcal</small></span>
    <span class="t-macro">蛋白 ${sum.p}g · 碳水 ${sum.c}g · 脂肪 ${sum.f}g</span>
    <span class="t-macro" style="margin-left:auto">佔今日目標 ${t.kcal ? ((sum.kcal / t.kcal) * 100).toFixed(0) : 0}%</span>`;
}

function addItemSheet(b) {
  openSheet('再加一項', `
    ${pickerHTML('ai')}
    <div class="picked-bar" id="ai-picked"><b>尚未選擇品項</b></div>
    ${customFoodHTML('ai')}
    <button class="btn btn-primary btn-lg" id="ai-ok" disabled>加入</button>`, () => {
    const okBtn = $('#ai-ok');
    const paint = () => {
      const food = picker.selected();
      $('#ai-picked').innerHTML = food
        ? `<b>${esc(food.zh)}</b><span>${food.kcal} kcal/100g</span>`
        : '<b>尚未選擇品項</b>';
      okBtn.disabled = !food;
    };
    const picker = mountPicker('ai', { onPick: paint });
    mountCustomFood('ai', (food) => {
      $('#ai-cf').open = false;
      $('#ai-q').value = '';
      picker.render();
      picker.select(food.id);
    });
    okBtn.addEventListener('click', () => {
      const food = picker.selected();
      if (!food) return;
      S.scan.items.push({ food, score: 1, portion: N.defaultPortion(food), alternatives: [{ food, score: 1 }] });
      closeSheet();
      renderResults(b);
    });
    paint();
  });
}

async function saveMealSheet() {
  if (!S.scan.items.length) return toast('沒有可儲存的項目', 'err');
  const items = currentItems();
  const sum = N.sumItems(items);
  const now = new Date();
  const hm = now.toTimeString().slice(0, 5);
  openSheet('儲存這一餐', `
    <p class="hint" style="margin:0">${sum.kcal} kcal · 蛋白 ${sum.p}g · 碳水 ${sum.c}g · 脂肪 ${sum.f}g</p>
    <div class="form-grid">
      <div class="field span2"><label>名稱</label><input class="input" id="sv-title" value="${esc(items.map((i) => i.name).join('、'))}"></div>
      <div class="field"><label>時間</label><input class="input" type="time" id="sv-time" value="${hm}"></div>
      <div class="field"><label>花費（選填）</label><input class="input" type="number" inputmode="decimal" id="sv-amount" placeholder="0"></div>
      <div class="field"><label>支出分類</label><select class="input" id="sv-cat">${N.EXPENSE_CATS.map((c) => `<option value="${c.id}">${c.ico} ${c.zh}</option>`).join('')}</select></div>
      <div class="field"><label>備註</label><input class="input" id="sv-note" placeholder="地點／心得"></div>
      <label class="field span2" style="flex-direction:row;align-items:center;gap:8px">
        <input type="checkbox" id="sv-photo" checked> <span style="font-size:.85rem">一併保存照片（存在本機）</span>
      </label>
    </div>
    <button class="btn btn-primary btn-lg" id="sv-ok">儲存</button>`, (root) => {
    $('#sv-ok', root).addEventListener('click', async () => {
      const [h, mi] = $('#sv-time', root).value.split(':').map(Number);
      const ts = new Date(); ts.setHours(h || 0, mi || 0, 0, 0);
      const entry = {
        id: db.uid(), type: 'meal', ts: ts.getTime(),
        title: $('#sv-title', root).value.trim() || items.map((i) => i.name).join('、'),
        items, ...sum,
        amount: Number($('#sv-amount', root).value) || 0,
        cat: $('#sv-cat', root).value,
        note: $('#sv-note', root).value.trim(),
        source: 'ai',
        engine: S.scan.meta?.engine || null,
      };
      await db.putEntry(entry, $('#sv-photo', root).checked ? S.scan.blob : null);
      await db.setKV('pendingScan', null).catch(() => {});
      await refreshEntries();
      closeSheet();
      S.scan.items = [];
      toast('已儲存這一餐', 'ok');
      go('today');
    });
  });
}

/* ------------------------------- camera -------------------------------- */

/**
 * Open the camera over the whole screen.
 *
 * It used to be a block inside the photo card, which on a phone meant squinting
 * at a letterboxed strip and reaching for a text button. The markup lives at the
 * top level of index.html rather than in the card, because .card sets
 * backdrop-filter and that makes it the containing block for fixed-position
 * descendants -- a fixed overlay nested inside it is clipped to the card.
 */
async function startCamera(b) {
  const root = $('#camera-root');
  const v = $('#camera-video');
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 } },
      audio: false,
    });
    S.scan.stream = stream;
    // Unhide BEFORE play(). iOS Safari rejects play() on a video that is not
    // being rendered, so doing this in the other order made every attempt land
    // in the catch below and report the camera as broken.
    root.hidden = false;
    document.body.classList.add('cam-open');
    v.srcObject = stream;
    await v.play();
    // Dimensions are not available until metadata arrives; the shutter needs them.
    if (!v.videoWidth) {
      await new Promise((res) => {
        const t = setTimeout(res, 3000);
        v.addEventListener('loadedmetadata', () => { clearTimeout(t); res(); }, { once: true });
      });
    }
  } catch (e) {
    stopCamera(b);
    toast(`無法開啟相機：${e.message || e}。改用「從圖庫選擇」。`, 'err');
  }
}

function stopCamera() {
  S.scan.stream?.getTracks().forEach((t) => t.stop());
  S.scan.stream = null;
  const v = $('#camera-video');
  if (v) v.srcObject = null;
  $('#camera-root').hidden = true;
  document.body.classList.remove('cam-open');
}

async function shutter(b) {
  const v = $('#camera-video');
  const btn = $('#camera-shutter');
  if (!v?.videoWidth) { toast('相機還沒準備好，再試一次', 'err'); return; }
  try {
    btn.disabled = true;
    const blob = await drawToBlob(v.videoWidth, v.videoHeight, (ctx, w, h) => ctx.drawImage(v, 0, 0, w, h), 0.9);
    stopCamera();
    await handlePhoto(blob, b);
  } catch (e) {
    toast(`拍攝失敗：${e.message || e}`, 'err');
  } finally {
    btn.disabled = false;
  }
}

/**
 * Wired once, at the document level, because the overlay sits outside #view and
 * the scan page's delegated [data-act] handler never sees clicks inside it.
 */
function wireCamera() {
  $('#camera-close').addEventListener('click', () => stopCamera());
  $('#camera-shutter').addEventListener('click', () => shutter(bindsOf($('#view'))));
  // Esc closes it on a desktop, where there is no obvious gesture to go back.
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && !$('#camera-root').hidden) stopCamera();
  });
}

/**
 * Rasterise into a JPEG blob.
 *
 * OffscreenCanvas.convertToBlob only landed in Safari 16.4, and BOTH the camera
 * shutter and the resize every picked photo goes through depend on it -- on an
 * older iOS that meant choosing a photo failed outright, not just the camera.
 * Falls back to a plain <canvas> + toBlob.
 */
async function drawToBlob(w, h, draw, quality = 0.88) {
  if (typeof OffscreenCanvas !== 'undefined' && OffscreenCanvas.prototype.convertToBlob) {
    const c = new OffscreenCanvas(w, h);
    draw(c.getContext('2d'), w, h);
    return c.convertToBlob({ type: 'image/jpeg', quality });
  }
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  draw(c.getContext('2d'), w, h);
  return new Promise((res, rej) => {
    c.toBlob((bl) => (bl ? res(bl) : rej(new Error('畫布轉檔失敗'))), 'image/jpeg', quality);
  });
}

/**
 * Resize so inference and storage stay cheap; the models work at 224-384 px
 * anyway, and a 12 MP phone photo held in memory alongside a loaded model is
 * exactly the pressure that gets a tab evicted on iOS.
 */
async function downscale(file, maxEdge, quality) {
  let w, h, draw;
  if (typeof createImageBitmap === 'function') {
    const bmp = await createImageBitmap(file);
    const s = Math.min(1, maxEdge / Math.max(bmp.width, bmp.height));
    w = Math.round(bmp.width * s); h = Math.round(bmp.height * s);
    draw = (ctx) => { ctx.drawImage(bmp, 0, 0, w, h); bmp.close?.(); };
  } else {
    const url = URL.createObjectURL(file);
    const img = await new Promise((res, rej) => {
      const i = new Image();
      i.onload = () => res(i); i.onerror = () => rej(new Error('無法讀取圖片'));
      i.src = url;
    });
    const s = Math.min(1, maxEdge / Math.max(img.naturalWidth, img.naturalHeight));
    w = Math.round(img.naturalWidth * s); h = Math.round(img.naturalHeight * s);
    draw = (ctx) => { ctx.drawImage(img, 0, 0, w, h); URL.revokeObjectURL(url); };
  }
  return drawToBlob(w, h, draw, quality);
}

/**
 * Shrink a photo until it fits the upload budget.
 *
 * Photos now go to Firestore, where a document caps at 1 MiB, so an 8 MP phone
 * JPEG cannot be stored as-is. Rather than reject it, quality and then
 * dimensions come down a step at a time until it fits.
 *
 * The ladder drops quality before resolution on purpose: for a photo of food the
 * thing that matters is being able to see the plate rim -- that is the scale
 * reference the whole gram estimate rests on -- and JPEG artefacts cost less of
 * that than throwing away pixels. Resolution only starts falling once quality is
 * already at 0.6, below which the compression itself starts eating edges.
 *
 * The last rung is a floor, not a guarantee. If even that is over budget the
 * blob is returned anyway and putEntry refuses it with a readable message,
 * which is better than looping forever on some pathological input.
 */
const PHOTO_LADDER = [
  [1280, 0.82], [1280, 0.70], [1152, 0.66], [1024, 0.62],
  [896, 0.60], [768, 0.55], [640, 0.50], [512, 0.45],
];

async function fitPhoto(file, budget = db.PHOTO_MAX_BYTES) {
  let out = null;
  for (const [edge, q] of PHOTO_LADDER) {
    out = await downscale(file, edge, q);
    if (out.size <= budget) {
      if (edge !== PHOTO_LADDER[0][0] || q !== PHOTO_LADDER[0][1]) {
        console.info(`[kcal] 照片壓到 ${edge}px q${q}：${Math.round(file.size / 1024)} KB → ${Math.round(out.size / 1024)} KB`);
      }
      return out;
    }
  }
  return out;
}

/* ------------------------- shared food picker -------------------------- */

/**
 * Searchable, category-grouped food list.
 *
 * Rendered as real buttons rather than a <select size=n>: on iOS and Android a
 * sized select becomes a native wheel / full-screen dialog that ignores
 * option[hidden], so the old search box filtered nothing on a phone, and a
 * native select cannot show category headings at all.
 *
 * @returns {string} markup; call mountPicker() on the container afterwards.
 */
function pickerHTML(domId) {
  return `
    <div class="field">
      <label>搜尋品項</label>
      <input class="input" type="search" id="${domId}-q" placeholder="輸入名稱，例如 雞胸、滷肉飯" autocomplete="off">
    </div>
    <div class="picker" id="${domId}-list"></div>`;
}

/**
 * @param {string} domId
 * @param {object} opts { selectedId, onPick(food) }
 * @returns {{render:(q?:string)=>void, select:(id:string)=>void, selected:()=>object}}
 */
/**
 * autoSelect picks the first match as you type, which is right when picking only
 * updates a preview (the manual-add sheet) and wrong when it commits and closes
 * (the per-dish picker) -- there, the first keystroke dismissed the sheet before
 * anything could be searched.
 */
function mountPicker(domId, { selectedId = null, onPick = () => {}, autoSelect = true } = {}) {
  const q = $(`#${domId}-q`);
  const list = $(`#${domId}-list`);
  let sel = selectedId;

  const render = (query = '') => {
    const needle = query.trim().toLowerCase();
    const rows = N.foods().filter((f) =>
      !needle || `${f.zh} ${f.en}`.toLowerCase().includes(needle));

    if (!rows.length) {
      list.innerHTML = `<div class="picker-empty">找不到「${esc(query)}」。<br>可以用下面的「自己新增品項」建一個。</div>`;
      return;
    }
    // User-created rows carry cat of a real category, so group them separately
    // by the custom flag rather than by cat.
    const groups = new Map();
    for (const f of rows) {
      const key = f.custom ? 'custom' : f.cat;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(f);
    }
    list.innerHTML = N.CATEGORIES
      .filter((c) => groups.has(c.id))
      .map((c) => `<div class="picker-group-label">${esc(c.zh)}</div>`
        + groups.get(c.id).map((f) => `
          <button type="button" class="picker-item ${f.id === sel ? 'is-sel' : ''}" data-pick="${f.id}">
            <b>${esc(f.zh)}</b>
            ${f.custom ? '<span class="tag-mine">自訂</span>' : ''}
            <small>${f.kcal} kcal/100g</small>
          </button>`).join('')).join('');
  };

  const select = (id) => {
    sel = id;
    $$('.picker-item', list).forEach((el) => el.classList.toggle('is-sel', el.dataset.pick === id));
    const food = N.getFood(id);
    if (food) onPick(food);
  };

  list.addEventListener('click', (ev) => {
    const id = ev.target.closest('[data-pick]')?.dataset.pick;
    if (id) select(id);
  });
  q.addEventListener('input', () => {
    render(q.value);
    // Auto-select the single obvious match so one tap is enough after a search.
    const first = $('.picker-item', list);
    if (autoSelect && q.value.trim() && first) select(first.dataset.pick);
  });

  render();
  return { render, select, selected: () => N.getFood(sel) };
}

/** Collapsible "add your own food" form, shared by both sheets. */
function customFoodHTML(domId) {
  return `
    <details class="custom-food" id="${domId}-cf">
      <summary>找不到？自己新增品項（會存進你的資料庫，之後都查得到）</summary>
      <div class="form-grid">
        <div class="field span2"><label>品項名稱</label><input class="input" id="${domId}-cf-name" placeholder="例如 阿婆魯肉飯"></div>
        <div class="field"><label>熱量</label><input class="input" type="number" inputmode="decimal" id="${domId}-cf-kcal" placeholder="0"></div>
        <div class="field"><label>這個熱量是指</label>
          <select class="input" id="${domId}-cf-basis">
            <option value="serving">一整份</option>
            <option value="per100">每 100 公克</option>
          </select></div>
        <div class="field" id="${domId}-cf-serve-wrap"><label>一份幾公克</label><input class="input" type="number" inputmode="numeric" id="${domId}-cf-serve" value="300"></div>
        <div class="field"><label>分類</label>
          <select class="input" id="${domId}-cf-cat">
            ${N.CATEGORIES.filter((c) => c.id !== 'custom').map((c) => `<option value="${c.id}"${c.id === 'dish' ? ' selected' : ''}>${esc(c.zh)}</option>`).join('')}
          </select></div>
        <div class="field"><label>蛋白質 g（選填）</label><input class="input" type="number" inputmode="decimal" id="${domId}-cf-p" placeholder="不填"></div>
        <div class="field"><label>碳水 g（選填）</label><input class="input" type="number" inputmode="decimal" id="${domId}-cf-c" placeholder="不填"></div>
        <div class="field"><label>脂肪 g（選填）</label><input class="input" type="number" inputmode="decimal" id="${domId}-cf-f" placeholder="不填"></div>
      </div>
      <p class="hint">三大營養素留白不會亂猜，該品項在營養素統計裡會標示為未填。</p>
      <div class="row-btns">
        <button class="btn btn-ghost btn-sm" id="${domId}-cf-ai">☁ 自動查詢營養值</button>
        <button class="btn btn-primary btn-sm" id="${domId}-cf-save">新增並選用</button>
      </div>
      <p class="hint" id="${domId}-cf-ai-note" style="margin-top:8px"></p>
    </details>`;
}

function mountCustomFood(domId, onCreated) {
  const basis = $(`#${domId}-cf-basis`);
  const serveWrap = $(`#${domId}-cf-serve-wrap`);
  const syncBasis = () => { serveWrap.hidden = basis.value !== 'serving'; };
  basis.addEventListener('change', syncBasis);
  syncBasis();

  /**
   * Fill the form from a lookup, as DEFAULTS rather than as a submission.
   *
   * Nothing is created here on purpose: the figures are a model's estimate, and
   * the user gets to see and change them before they enter the food table. That
   * is the difference between a helpful prefill and the app quietly inventing a
   * row on their behalf.
   */
  const aiBtn = $(`#${domId}-cf-ai`);
  const aiNote = $(`#${domId}-cf-ai-note`);
  aiBtn.addEventListener('click', async () => {
    const name = $(`#${domId}-cf-name`).value.trim();
    if (!name) { aiNote.innerHTML = '<b style="color:var(--danger)">請先填品項名稱</b>'; return; }
    const label = aiBtn.textContent;
    aiBtn.disabled = true;
    aiBtn.textContent = '查詢中…';
    aiNote.textContent = '';
    try {
      const { foods, rejected } = await lookupFoods([name]);
      const f = foods?.[0];
      if (!f) {
        aiNote.innerHTML = '<b style="color:var(--danger)">查不到可信的營養值</b>'
          + (rejected?.length ? `（${esc(rejected.map((x) => x.why).join('；'))}）` : '')
          + '，請自己填。';
        return;
      }
      $(`#${domId}-cf-kcal`).value = f.kcal;
      basis.value = 'per100';
      syncBasis();
      $(`#${domId}-cf-serve`).value = f.serve;
      $(`#${domId}-cf-cat`).value = f.cat;
      $(`#${domId}-cf-p`).value = f.p;
      $(`#${domId}-cf-c`).value = f.c;
      $(`#${domId}-cf-f`).value = f.f;
      aiNote.innerHTML = `<b style="color:var(--warn)">已填入 AI 估計值</b>：每 100 g ${f.kcal} kcal`
        + `，建議一份 ${f.serve} g${f.note ? `（${esc(f.note)}）` : ''}。`
        + '<br>這是估計不是查表值，<b>按「新增並選用」之前可以直接改</b>。';
    } catch (e) {
      aiNote.innerHTML = `<b style="color:var(--danger)">查詢失敗：${esc(e.message)}</b>`;
    } finally {
      aiBtn.disabled = false;
      aiBtn.textContent = label;
    }
  });

  $(`#${domId}-cf-save`).addEventListener('click', async () => {
    try {
      const food = N.makeCustomFood({
        name: $(`#${domId}-cf-name`).value,
        kcal: $(`#${domId}-cf-kcal`).value,
        basis: basis.value,
        serveGrams: $(`#${domId}-cf-serve`).value,
        cat: $(`#${domId}-cf-cat`).value,
        p: $(`#${domId}-cf-p`).value,
        c: $(`#${domId}-cf-c`).value,
        f: $(`#${domId}-cf-f`).value,
      });
      const list = [food, ...N.customFoods()];
      N.setCustomFoods(list);
      await db.setKV('customFoods', list);
      toast(`已新增「${food.zh}」到你的資料庫`, 'ok');
      onCreated(food);
    } catch (e) {
      toast(e.message, 'err');
    }
  });
}

/**
 * Recognise through the Cloudflare proxy.
 *
 * This replaces the identification step only. Grams still come from the
 * container/fill geometry and calories from foods.json, so the calibrated part
 * of the app is untouched and a remote outage degrades to the local engine
 * rather than to nothing.
 */

/* --------------------------- entry detail sheet ------------------------- */

/**
 * Recompute one item's nutrition after its weight changed.
 *
 * Prefers the food table, because that is where the per-100 g numbers live. But
 * a row can be gone -- a custom food the user deleted, or an id dropped from
 * foods.json -- and in that case the stored values are scaled by the weight
 * ratio instead. Falling back keeps an old record editable rather than making it
 * read-only, or worse, silently zeroing its calories.
 */
/**
 * Nutrition for an item at a given weight, derived from a STABLE reference.
 *
 * The reference is the food table when the row still exists, and otherwise the
 * `_base` snapshot taken when the sheet opened. It is never the item's current
 * values, which is the bug this replaces: the calorie box scaled the live p/c/f
 * on every keystroke, so emptying the field once multiplied them by zero and no
 * later edit could bring them back -- the macros were destroyed silently while
 * the calorie figure looked fine.
 */
function baseMacros(item, grams) {
  const food = N.getFood(item.foodId);
  if (food) return N.macrosFor(food, grams);
  const b = item._base || item;
  const k = b.grams > 0 ? grams / b.grams : 0;
  const r = (v) => Math.round((v || 0) * k * 10) / 10;
  return { kcal: Math.round((b.kcal || 0) * k), p: r(b.p), c: r(b.c), f: r(b.f) };
}

function rescaleItem(item, grams) {
  // manualKcal is dropped: the weight is what the user is driving now, and
  // keeping the override would freeze the calories against the grams beside it.
  return { ...item, grams, manualKcal: null, ...baseMacros(item, grams) };
}

const localInput = (ts) => {
  const d = new Date(ts);
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 16);
};

/** Open one record for viewing and editing. */
function entrySheet(id) {
  const entry = S.entries.find((e) => e.id === id);
  if (!entry) { toast('找不到這筆紀錄', 'err'); return; }
  // A clone, so abandoning the sheet cannot leave edited values in S.entries.
  // _base is the reference every later recalculation scales from, captured
  // before any editing can change the values it would otherwise read back.
  let draft = {
    ...entry,
    items: (entry.items || []).map((i) => ({
      ...i,
      _base: { grams: i.grams, kcal: i.kcal, p: i.p, c: i.c, f: i.f },
    })),
  };
  const isMeal = draft.type === 'meal';


  const catOpts = N.EXPENSE_CATS.map((c) =>
    `<option value="${c.id}" ${c.id === draft.cat ? 'selected' : ''}>${c.ico} ${c.zh}</option>`).join('');

  openSheet(isMeal ? '編輯餐點' : '編輯支出', `
    <img class="sheet-photo" data-sheet-photo hidden alt="這餐的照片">
    <div class="form-grid">
      <div class="field span2"><label>名稱</label>
        <input class="input" id="es-title" value="${esc(draft.title || '')}" placeholder="${isMeal ? '一餐' : '支出'}"></div>
      <div class="field span2"><label>時間</label>
        <input class="input" type="datetime-local" id="es-ts" value="${localInput(draft.ts)}"></div>
      <div class="field"><label>金額${isMeal ? '（選填）' : ''}</label>
        <input class="input" type="number" inputmode="decimal" id="es-amount" value="${draft.amount ?? ''}" placeholder="0"></div>
      <div class="field"><label>分類</label><select class="input" id="es-cat">${catOpts}</select></div>
      <div class="field span2"><label>備註</label>
        <input class="input" id="es-note" value="${esc(draft.note || '')}" placeholder="選填"></div>
    </div>
    ${isMeal ? '<div class="es-items" id="es-items"></div><div class="totals" id="es-totals"></div>' : ''}
    <div class="row-btns" style="margin-top:16px">
      <button class="btn btn-primary btn-lg" id="es-save" style="flex:1">儲存</button>
      <button class="btn btn-ghost btn-lg" id="es-del">刪除</button>
    </div>`, () => {
    const paintTotalsOnly = () => {
      const sum = N.sumItems(draft.items);
      draft.kcal = sum.kcal; draft.p = sum.p; draft.c = sum.c; draft.f = sum.f;
      const el = $('#es-totals');
      if (el) {
        el.innerHTML = `<span class="t-kcal">${Math.round(sum.kcal)}<small style="font-size:.9rem"> kcal</small></span>`
          + `<span class="t-macro">蛋白 ${sum.p}g · 碳水 ${sum.c}g · 脂肪 ${sum.f}g</span>`;
      }
    };

    const paintItems = () => {
      if (!isMeal) return;
      const box = $('#es-items');
      box.innerHTML = draft.items.length
        ? draft.items.map((it, i) => `
          <div class="es-item" data-i="${i}">
            <div class="es-item-main">
              <b>${esc(it.name)}${it.estimated ? ' <span class="est-tag">AI 估計</span>' : ''}</b>
              <small data-macro="${i}">${it.p != null ? `P${it.p} C${it.c} F${it.f}` : '營養素未填'}</small>
            </div>
            <input class="input gram-input" type="number" inputmode="numeric" min="1" max="5000"
                   data-g="${i}" value="${Math.round(it.grams || 0)}" aria-label="${esc(it.name)} 公克數">
            <span class="muted" style="font-size:.78rem">g</span>
            <input class="input gram-input" type="number" inputmode="numeric" min="0" max="9000"
                   data-k="${i}" value="${Math.round(it.kcal || 0)}" aria-label="${esc(it.name)} 熱量">
            <span class="muted" style="font-size:.78rem">kcal</span>
            <button class="icon-btn" data-rm="${i}" aria-label="移除">✕</button>
          </div>`).join('')
        : '<p class="hint">這筆沒有品項，熱量會以 0 計算。</p>';

      paintTotalsOnly();

      $$('[data-g]', box).forEach((inp) => {
        inp.addEventListener('blur', () => {
          if (inp.value.trim() === '' || Number(inp.value) < 1) {
            inp.value = Math.round(draft.items[Number(inp.dataset.g)].grams || 1);
          }
        });
        inp.addEventListener('input', () => {
          const i = Number(inp.dataset.g);
          if (inp.value.trim() === '') return;   // mid-typing, not zero grams
          const g = Math.min(5000, Math.max(1, Number(inp.value) || 0));
          draft.items[i] = rescaleItem(draft.items[i], g);
          // Totals only; rebuilding the rows here would steal focus from the
          // field being typed into.
          paintTotalsOnly();
          const it = draft.items[i];
          const row = inp.closest('.es-item');
          row.querySelector('[data-macro]').textContent =
            it.p != null ? `P${it.p} C${it.c} F${it.f}` : '營養素未填';
          // The weight drives the calories again, so any hand-typed figure here
          // is replaced rather than left contradicting the grams beside it.
          row.querySelector('[data-k]').value = Math.round(it.kcal || 0);
        });
      });
      $$('[data-k]', box).forEach((inp) => {
        const applyKcal = (raw) => {
          const i = Number(inp.dataset.k);
          const it = draft.items[i];
          const base = baseMacros(it, it.grams);
          if (raw.trim() === '' || !Number.isFinite(Number(raw))) {
            // Empty while focused means mid-typing. Restore the computed figure
            // rather than committing a zero that would scale the macros away.
            draft.items[i] = { ...it, manualKcal: null, ...base };
          } else {
            const want = Math.max(0, Math.min(9000, Number(raw)));
            // Scaled from `base`, never from the item's own current values, so
            // repeated keystrokes cannot compound and a zero cannot be absorbing.
            const k = base.kcal > 0 ? want / base.kcal : 0;
            draft.items[i] = {
              ...it,
              kcal: want,
              p: +((base.p || 0) * k).toFixed(1),
              c: +((base.c || 0) * k).toFixed(1),
              f: +((base.f || 0) * k).toFixed(1),
              manualKcal: want,
            };
          }
          const now = draft.items[i];
          inp.closest('.es-item').querySelector('[data-macro]').textContent =
            now.p != null ? `P${now.p} C${now.c} F${now.f}` : '營養素未填';
          paintTotalsOnly();
        };

        inp.addEventListener('input', () => applyKcal(inp.value));
        inp.addEventListener('blur', () => {
          if (inp.value.trim() === '' || !Number.isFinite(Number(inp.value))) {
            const i = Number(inp.dataset.k);
            inp.value = Math.round(baseMacros(draft.items[i], draft.items[i].grams).kcal);
            applyKcal(inp.value);
          }
        });
      });
      $$('[data-rm]', box).forEach((btn) => {
        btn.addEventListener('click', () => {
          draft.items.splice(Number(btn.dataset.rm), 1);
          paintItems();
        });
      });
    };
    paintItems();

    $('#es-save').addEventListener('click', async () => {
      const ts = new Date($('#es-ts').value).getTime();
      if (!Number.isFinite(ts)) { toast('時間格式不正確', 'err'); return; }
      const next = {
        ...draft,
        // _base is sheet-local scaffolding and must not be written to storage.
        items: draft.items.map(({ _base, ...rest }) => rest),
        ts,
        title: $('#es-title').value.trim(),
        amount: Number($('#es-amount').value) || 0,
        cat: $('#es-cat').value,
        note: $('#es-note').value.trim(),
      };
      try {
        db.clearPhotoSyncError();
        await db.putEntry(next);
        await refreshEntries();
        closeSheet();
        toast('已儲存', 'ok');
        if (db.photoSyncError()) toast('照片只存在這台裝置：雲端規則尚未允許照片', 'err');
        go(S.route);
      } catch (e) {
        toast(`儲存失敗：${e.message}`, 'err');
      }
    });

    $('#es-del').addEventListener('click', async () => {
      if (!confirm('刪除這筆紀錄？照片也會一併刪除。')) return;
      await db.deleteEntry(id);
      await refreshEntries();
      closeSheet();
      toast('已刪除', 'ok');
      go(S.route);
    });
  });

  // The photo is fetched AFTER the sheet is on screen, never before it.
  //
  // getPhoto falls back to Firestore when the image is not on this device, and
  // awaiting that first meant the tap did nothing for the length of a network
  // round trip -- measured at 393 ms on a fast connection for a record that has
  // NO photo at all, and seconds on a phone, which reads as "I have to tap
  // twice". The form is the content here; the image is decoration and can
  // arrive late.
  loadSheetPhoto(id);
}

async function loadSheetPhoto(id) {
  const img = $('[data-sheet-photo]', $('#sheet-body'));
  if (!img) return;
  let url = null;
  try {
    const blob = await db.getPhoto(id);
    if (!blob) return;
    // The sheet may have been closed, or a different record opened, while this
    // was in flight; writing into a stale element would show the wrong photo.
    if (!img.isConnected || $('#sheet-root').hidden) return;
    url = URL.createObjectURL(blob);
    img.src = url;
    img.hidden = false;
  } catch { /* no photo is normal: older records never uploaded one */ }
  if (!url) return;
  const root = $('#sheet-root');
  const obs = new MutationObserver(() => {
    if (root.hidden) { URL.revokeObjectURL(url); obs.disconnect(); }
  });
  obs.observe(root, { attributes: true, attributeFilter: ['hidden'] });
}

/* -------------------------- manual entry sheets ------------------------- */

function manualMealSheet() {
  openSheet('手動加餐', `
    ${pickerHTML('mm')}
    <div class="picked-bar" id="mm-picked"><b>尚未選擇品項</b></div>
    <div class="slider-row">
      <label>重量</label>
      <input type="range" id="mm-g" min="10" max="1200" step="5" value="200">
      <input class="input gram-input" type="number" inputmode="numeric" id="mm-gnum" value="200" style="width:5.5em;flex:none;text-align:right">
    </div>
    <div class="form-grid">
      <div class="field"><label>時間</label><input class="input" type="time" id="mm-time" value="${new Date().toTimeString().slice(0, 5)}"></div>
      <div class="field"><label>花費（選填）</label><input class="input" type="number" inputmode="decimal" id="mm-amount" placeholder="0"></div>
    </div>
    ${customFoodHTML('mm')}
    <button class="btn btn-primary btn-lg" id="mm-ok" disabled>加入</button>`, () => {
    const g = $('#mm-g'), gnum = $('#mm-gnum'), okBtn = $('#mm-ok');

    const paint = () => {
      const food = picker.selected();
      if (!food) { $('#mm-picked').innerHTML = '<b>尚未選擇品項</b>'; okBtn.disabled = true; return; }
      const grams = Number(g.value);
      const mac = N.macrosFor(food, grams);
      $('#mm-picked').innerHTML = `<b>${esc(food.zh)}</b><span>${mac.kcal} kcal</span>`
        + `<span class="muted" style="font-family:var(--mono)">${food.macrosUnknown ? '營養素未填' : `P${mac.p} C${mac.c} F${mac.f}`}</span>`;
      okBtn.disabled = false;
    };

    const picker = mountPicker('mm', {
      onPick: (food) => { g.value = food.serve || 200; gnum.value = g.value; paint(); },
    });

    g.addEventListener('input', () => { gnum.value = g.value; paint(); });
    gnum.addEventListener('input', () => {
      const v = Math.min(5000, Math.max(1, Number(gnum.value) || 0));
      g.value = Math.min(1200, v);
      paint();
    });

    mountCustomFood('mm', (food) => {
      $('#mm-cf').open = false;
      $('#mm-q').value = '';
      picker.render();
      picker.select(food.id);
      $('#mm-picked').scrollIntoView({ block: 'center', behavior: 'smooth' });
    });

    okBtn.addEventListener('click', async () => {
      const food = picker.selected();
      if (!food) return;
      const grams = Math.max(1, Number(gnum.value) || Number(g.value));
      const mac = N.macrosFor(food, grams);
      const [h, mi] = $('#mm-time').value.split(':').map(Number);
      const ts = new Date(); ts.setHours(h || 0, mi || 0, 0, 0);
      await db.putEntry({
        id: db.uid(), type: 'meal', ts: ts.getTime(), title: food.zh,
        items: [{ foodId: food.id, name: food.zh, grams, ...mac, macrosUnknown: !!food.macrosUnknown }],
        ...mac,
        amount: Number($('#mm-amount').value) || 0, cat: 'meal', note: '', source: 'manual',
      });
      await refreshEntries(); closeSheet(); toast('已加入', 'ok'); go(S.route);
    });

    paint();
  });
}

function expenseSheet() {
  openSheet('只記帳', `
    <div class="form-grid">
      <div class="field"><label>金額</label><input class="input" type="number" inputmode="decimal" id="ex-amount" placeholder="0" autofocus></div>
      <div class="field"><label>分類</label><select class="input" id="ex-cat">${N.EXPENSE_CATS.map((c) => `<option value="${c.id}">${c.ico} ${c.zh}</option>`).join('')}</select></div>
      <div class="field span2"><label>名稱</label><input class="input" id="ex-title" placeholder="例如 便利商店"></div>
      <div class="field"><label>時間</label><input class="input" type="time" id="ex-time" value="${new Date().toTimeString().slice(0, 5)}"></div>
      <div class="field"><label>備註</label><input class="input" id="ex-note"></div>
    </div>
    <button class="btn btn-primary btn-lg" id="ex-ok">儲存</button>`, (root) => {
    $('#ex-ok', root).addEventListener('click', async () => {
      const amount = Number($('#ex-amount', root).value);
      if (!amount) return toast('請輸入金額', 'err');
      const [h, mi] = $('#ex-time', root).value.split(':').map(Number);
      const ts = new Date(); ts.setHours(h || 0, mi || 0, 0, 0);
      await db.putEntry({
        id: db.uid(), type: 'expense', ts: ts.getTime(),
        title: $('#ex-title', root).value.trim(), amount,
        cat: $('#ex-cat', root).value, note: $('#ex-note', root).value.trim(),
      });
      await refreshEntries(); closeSheet(); toast('已記帳', 'ok'); go(S.route);
    });
  });
}

/* -------------------------------- log page ------------------------------ */

RENDERERS.log = (b) => {
  const paint = () => {
    let rows = S.entries;
    if (S.logFilter !== 'all') rows = rows.filter((e) => e.type === S.logFilter);
    if (S.logQuery) {
      const q = S.logQuery.toLowerCase();
      rows = rows.filter((e) => `${e.title || ''} ${e.note || ''} ${(e.items || []).map((i) => i.name).join(' ')}`.toLowerCase().includes(q));
    }
    if (!rows.length) { b.logList.innerHTML = emptyBox('沒有符合的紀錄'); return; }
    const groups = {};
    rows.forEach((e) => { (groups[dayKey(e.ts)] ||= []).push(e); });
    b.logList.innerHTML = Object.entries(groups).map(([k, list]) => {
      const kcal = list.filter((e) => e.type === 'meal').reduce((s, e) => s + (e.kcal || 0), 0);
      const spend = list.reduce((s, e) => s + (e.amount || 0), 0);
      return `<div style="display:flex;justify-content:space-between;align-items:baseline;padding:14px 4px 6px">
          <b style="font-size:.86rem">${k}</b>
          <span class="muted" style="font-family:var(--mono);font-size:.76rem">${Math.round(kcal)} kcal · ${fmtMoney(spend)}</span>
        </div>${list.map(entryHTML).join('')}`;
    }).join('');
    paintThumbs(b.logList);
  };
  paint();
  wireEntryList(b.logList);
  b.logFilter.addEventListener('click', (ev) => {
    const f = ev.target.closest('[data-filter]');
    if (!f) return;
    S.logFilter = f.dataset.filter;
    $$('button', b.logFilter).forEach((x) => x.classList.toggle('is-active', x === f));
    paint();
  });
  b.logSearch.value = S.logQuery;
  b.logSearch.addEventListener('input', (e) => { S.logQuery = e.target.value.trim(); paint(); });
};

/* ------------------------------ stats page ------------------------------ */

RENDERERS.stats = (b) => {
  const paint = () => {
    const days = S.statsRange;
    const s = seriesByDay(days);
    const t = targets();
    b.chartKcal.innerHTML = barChart(s.map((x) => ({ label: x.label, value: x.kcal })), t.kcal);

    const p = s.reduce((a, x) => a + x.p, 0), c = s.reduce((a, x) => a + x.c, 0), f = s.reduce((a, x) => a + x.f, 0);
    b.chartMacro.innerHTML = stackedBar([
      { label: '蛋白質', value: p * 4, color: 'var(--accent-2)', suffix: `${Math.round(p)}g` },
      { label: '碳水', value: c * 4, color: 'var(--warn)', suffix: `${Math.round(c)}g` },
      { label: '脂肪', value: f * 9, color: 'var(--accent-3)', suffix: `${Math.round(f)}g` },
    ]) + `<p class="hint">依熱量貢獻計算。建議區間：蛋白 25–35%、碳水 35–50%、脂肪 20–35%。</p>`;

    const from = startOfDay(Date.now() - (days - 1) * 86400000);
    const rows = S.entries.filter((e) => e.ts >= from);
    const byCat = {};
    rows.forEach((e) => { if (e.amount) byCat[e.cat || 'other'] = (byCat[e.cat || 'other'] || 0) + e.amount; });
    const COLORS = ['var(--accent)', 'var(--accent-2)', 'var(--accent-3)', 'var(--warn)', 'var(--danger)', 'var(--text-faint)'];
    b.chartSpend.innerHTML = stackedBar(N.EXPENSE_CATS.map((cc, i) => ({
      label: cc.zh, value: byCat[cc.id] || 0, color: COLORS[i % COLORS.length], suffix: fmtMoney(byCat[cc.id] || 0),
    }))) + `<p class="hint">${days} 天共 ${fmtMoney(Object.values(byCat).reduce((a, x) => a + x, 0))}，日均 ${fmtMoney(Object.values(byCat).reduce((a, x) => a + x, 0) / days)}。</p>`;

    const byFood = {};
    rows.filter((e) => e.type === 'meal').forEach((e) => (e.items || []).forEach((i) => {
      byFood[i.name] = (byFood[i.name] || 0) + (i.kcal || 0);
    }));
    const top = Object.entries(byFood).sort((a, x) => x[1] - a[1]).slice(0, 8)
      .map(([label, value]) => ({ label, value, display: `${Math.round(value)} kcal` }));
    b.topFoods.innerHTML = rankList(top);
  };
  paint();
  b.rangeSeg.addEventListener('click', (ev) => {
    const el = ev.target.closest('[data-range]');
    if (!el) return;
    S.statsRange = Number(el.dataset.range);
    $$('button', b.rangeSeg).forEach((x) => x.classList.toggle('is-active', x === el));
    paint();
  });
};

/* ----------------------------- settings page ---------------------------- */

RENDERERS.settings = (b, root) => {
  const p = S.profile;
  b.profileForm.innerHTML = `
    <div class="field"><label>生理性別（用於 BMR 公式）</label>
      <select class="input" data-p="sex"><option value="m" ${p.sex === 'm' ? 'selected' : ''}>男性</option><option value="f" ${p.sex === 'f' ? 'selected' : ''}>女性</option></select></div>
    <div class="field"><label>年齡</label><input class="input" type="number" data-p="age" value="${p.age}"></div>
    <div class="field"><label>身高 (cm)</label><input class="input" type="number" data-p="height" value="${p.height}"></div>
    <div class="field"><label>體重 (kg)</label><input class="input" type="number" step="0.1" data-p="weight" value="${p.weight}"></div>
    <div class="field span2"><label>活動量</label><select class="input" data-p="activity">${N.ACTIVITY.map((a) => `<option value="${a.id}" ${a.id === p.activity ? 'selected' : ''}>${a.zh} ×${a.k}</option>`).join('')}</select></div>
    <div class="field span2"><label>目標</label><select class="input" data-p="goal">${N.GOALS.map((g) => `<option value="${g.id}" ${g.id === p.goal ? 'selected' : ''}>${g.zh}</option>`).join('')}</select></div>
    <div class="field span2"><label>自訂每日熱量上限（留空則用上面自動推算）</label><input class="input" type="number" data-p="manualTarget" value="${p.manualTarget ?? ''}" placeholder="自動"></div>`;

  b.moneyForm.innerHTML = `
    <div class="field"><label>幣別符號</label><input class="input" data-p="currency" value="${esc(p.currency)}"></div>
    <div class="field"><label>每月飲食預算</label><input class="input" type="number" data-p="budgetMonthly" value="${p.budgetMonthly}"></div>`;

  const paintTdee = () => {
    const t = N.macroTargets(S.profile);
    b.tdeeBox.innerHTML = `
      <div class="totals" style="margin-top:4px">
        <span class="t-kcal">${t.kcal}<small style="font-size:.9rem"> kcal/日</small></span>
        <span class="t-macro">BMR ${N.bmr(S.profile)} · TDEE ${N.tdee(S.profile)}</span>
        <span class="t-macro" style="margin-left:auto">蛋白 ${t.p}g · 碳水 ${t.c}g · 脂肪 ${t.f}g</span>
      </div>
      <p class="hint">BMR 用 Mifflin-St Jeor 公式。蛋白質目標以體重計（減脂期 2.0 g/kg，其他 1.6 g/kg），脂肪抓總熱量 27%，其餘給碳水。</p>`;
  };
  paintTdee();

  root.addEventListener('change', async (ev) => {
    const key = ev.target.dataset.p;
    if (!key) return;
    let v = ev.target.value;
    if (['age', 'height', 'weight', 'budgetMonthly'].includes(key)) v = Number(v) || 0;
    if (key === 'manualTarget') v = v === '' ? null : Number(v);
    S.profile[key] = v;
    await db.setKV('profile', S.profile);
    paintTdee();
    toast('已儲存設定', 'ok');
  });


  const paintCloud = async () => {
    const cfg = await db.getKV('cloud', {});
    b.cloudEndpoint.value = cfg.endpoint || '';
    b.cloudToken.value = cfg.token || '';
    const src = cloudSource();
    const on = cloudReady();
    b.cloudChip.textContent = { builtin: '已內建', manual: '自訂設定', none: '未設定' }[src];
    b.cloudChip.className = on ? 'chip ok' : 'chip';
    b.cloudHint.innerHTML = src === 'builtin'
      ? `辨識服務已內建，開啟網站就能直接用，端點是 <code>${esc(cloudEndpoint())}</code>。`
        + '<br><b>照片會上傳到這個端點處理</b>，再由模型回傳菜名；分量與熱量仍由這台裝置計算。'
        + '<br>下面兩格留空即可，只有在內建 token 被換掉或用完額度時才需要自己填。'
      : src === 'manual'
        ? `目前使用你自己填的設定（<code>${esc(cloudEndpoint())}</code>）。按「清除」會回到內建的那一組。`
        : '這個版本沒有內建 token（本機開發或建置時沒帶到 secret）。請填入端點與 token，或用有注入 secret 的 GitHub Pages 版本。';
  };
  paintCloud();

  const paintCustom = () => {
    const list = N.customFoods();
    b.customCount.textContent = list.length ? `${list.length} 項` : '';
    b.customList.innerHTML = list.length ? list.map((f) => `
      <div class="entry">
        <div class="entry-thumb">${f.estimated ? '☁' : '✎'}</div>
        <div class="entry-main"><b>${esc(f.zh)}${f.estimated ? ' <span class="est-tag">AI 估計</span>' : ''}</b><small>${N.catName(f.cat)}${f.macrosUnknown ? ' · 營養素未填' : ` · P${f.p} C${f.c} F${f.f}`}${f.estNote ? ` · ${esc(f.estNote)}` : ''}</small></div>
        <div class="entry-right"><b>${f.kcal}</b><small>kcal/100g</small></div>
        <button class="icon-btn entry-del" data-del-food="${f.id}" aria-label="刪除">✕</button>
      </div>`).join('') : emptyBox('還沒有自訂品項，在「手動加餐」裡可以新增', '✎');
  };
  paintCustom();

  b.customList.addEventListener('click', async (ev) => {
    const id = ev.target.closest('[data-del-food]')?.dataset.delFood;
    if (!id) return;
    const food = N.getFood(id);
    if (!confirm(`刪除自訂品項「${food?.zh || id}」？已經記錄過的餐點不會受影響。`)) return;
    const next = N.customFoods().filter((f) => f.id !== id);
    N.setCustomFoods(next);
    await db.setKV('customFoods', next);
    paintCustom();
    toast('已刪除', 'ok');
  });

  db.countEntries().then(async (n) => {
    const u = await db.usage();
    const who = db.currentUser();
    // Say where the records actually are. "0 筆紀錄" means something very
    // different depending on whether that is this device or a shared account.
    const where = db.isCloud()
      ? `「${who.name}」的帳號（Firestore，多裝置共用）`
      : '這台裝置（IndexedDB，不同步）';
    b.dataStats.innerHTML = `目前 ${n} 筆紀錄，存在${esc(where)}。`
      + (u ? `本機已用 ${(u.usage / 1048576).toFixed(1)} MB / 可用 ${(u.quota / 1073741824).toFixed(1)} GB。` : '')
      + '匯出不含照片。'
      + (db.isCloud()
        ? '<br><b>名稱不是密碼</b> —— 知道名稱的人都能讀寫這份紀錄。照片只留在拍攝的那台裝置上。'
        : '');
  });

  root.addEventListener('click', async (ev) => {
    const act = ev.target.closest('[data-act]')?.dataset.act;
    if (act === 'export') {
      const data = await db.exportAll();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      a.download = `kcal-export-${dayKey(Date.now())}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
    }
    if (act === 'import') {
      const inp = document.createElement('input');
      inp.type = 'file'; inp.accept = 'application/json';
      inp.onchange = async () => {
        try {
          await db.importAll(JSON.parse(await inp.files[0].text()));
          await loadState(); toast('已匯入', 'ok'); go('today');
        } catch (e) { toast(e.message, 'err'); }
      };
      inp.click();
    }
    if (act === 'wipe') {
      if (!confirm('這會永久刪除這台裝置上所有飲食與記帳紀錄，確定嗎？')) return;
      await db.wipe(); await loadState(); toast('已清空', 'ok'); go('today');
    }
    if (act === 'cloud-save') {
      const endpoint = b.cloudEndpoint.value.trim();
      const token = b.cloudToken.value.trim();
      if (!/^https:\/\/.+/.test(endpoint)) { toast('端點必須是 https:// 開頭的網址', 'err'); return; }
      if (!token) { toast('請填入 token', 'err'); return; }
      setCloud({ endpoint, token });
      await db.setKV('cloud', { endpoint, token });
      await paintCloud();
      b.cloudHint.innerHTML = '測試中…';
      try {
        await pingCloud();
        b.cloudHint.innerHTML = '<b style="color:var(--accent)">連線成功</b> —— 端點、CORS 與 token 都正確。';
        toast('雲端連線成功', 'ok');
      } catch (e) {
        // Kept in step with what the proxy actually returns. A diagnosis that
        // names the wrong system costs more time than no diagnosis at all, so
        // this list is updated whenever the worker's error paths change.
        b.cloudHint.innerHTML = `<b style="color:var(--danger)">測試失敗：${esc(e.message)}</b>`
          + '<br>對照：<b>401</b> = 這裡填的 token 與後端的 APP_TOKEN 不符。'
          + '<b>500</b> = 後端沒設模型金鑰。'
          + '<b>502 + API key</b> = 供應商拒絕那把金鑰（無效或沒額度）。'
          + '<b>502 + model</b> = 模型 id 問題，後端會自動改抓現有模型，若持續出現請重新部署。'
          + '<b>Failed to fetch 或 CORS</b> = 後端的 ALLOWED_ORIGIN 沒包含你現在這個網域'
          + `（目前是 <code>${esc(location.origin)}</code>）。`;
        toast(`測試失敗：${e.message}`, 'err');
      }
    }
    if (act === 'cloud-clear') {
      setCloud({});
      await db.setKV('cloud', {});
      await paintCloud();
      toast('已清除雲端設定', 'ok');
    }
  });
};

/* ------------------------------- sign-in -------------------------------- */

/**
 * Choose whose records to show.
 *
 * This is NOT authentication and the UI says so. There is no password, so
 * anyone who opens the site can type any name and read or change those records.
 * That was a deliberate choice for a shared household tracker; the note under
 * the button exists so nobody discovers it by surprise later.
 */
function showSignin() {
  const root = $('#signin-root');
  const input = $('#signin-name');
  const note = $('#signin-note');
  root.hidden = false;
  note.innerHTML = '名稱只是用來分開每個人的紀錄，<b>沒有密碼也不是登入</b> —— 知道名稱的人都看得到這份紀錄。';

  const btn = $('#signin-go');
  const go = async (name) => {
    const label = btn.textContent;
    try {
      btn.disabled = true;
      btn.textContent = '載入中…';
      await db.setUser(name);
      const { moved } = await db.migrateLocalToCloud();
      // Render BEFORE uncovering. Hiding the overlay first left the app blank
      // for as long as the first Firestore round trip took -- measured at 4.5 s
      // on a throttled connection, and the user hit it on a phone. Tapping a tab
      // appeared to fix it only because go() renders synchronously.
      await startApp();
      root.hidden = true;
      if (moved) toast(`已把這台裝置原本的 ${moved} 筆紀錄歸到「${db.currentUser().name}」`, 'ok');
    } catch (e) {
      // Make sure the overlay is the thing on screen, otherwise this message is
      // written into a hidden element and the failure is invisible.
      root.hidden = false;
      note.innerHTML = `<b style="color:var(--danger)">${esc(e.message)}</b>`
        + '<br>紀錄沒有遺失。可以再試一次，或檢查網路。';
      btn.disabled = false;
      btn.textContent = label;
    }
  };

  $('#signin-go').onclick = () => go(input.value);
  input.onkeydown = (ev) => { if (ev.key === 'Enter') go(input.value); };

  // Offering the existing names matters more than it looks: typing a name that
  // differs only in case or spacing would otherwise open an empty account, which
  // reads as "my records are gone".
  db.listUsers().then((users) => {
    if (!users.length) return;
    $('#signin-known-hint').hidden = false;
    $('#signin-known').innerHTML = users.map((u) =>
      `<button data-user="${esc(u.name)}"><span class="who">${esc([...u.name][0] || '?')}</span>${esc(u.name)}</button>`).join('');
    $('#signin-known').onclick = (ev) => {
      const n = ev.target.closest('[data-user]')?.dataset.user;
      if (n) go(n);
    };
  }).catch((e) => {
    note.innerHTML = `<b style="color:var(--danger)">讀取名單失敗：${esc(e.message)}</b>`
      + '<br>仍然可以直接輸入名稱開始；這通常代表 Firestore 規則或網路有問題。';
  });

  input.focus();
}

function paintUserButton() {
  const btn = $('#btn-user');
  const u = db.currentUser();
  if (!btn) return;
  btn.hidden = !firebaseConfigured();
  if (u) {
    btn.textContent = [...u.name][0] || '◍';
    btn.title = `目前：${u.name}（點擊切換）`;
  }
  btn.onclick = async () => {
    if (!confirm(`切換使用者？目前是「${u?.name ?? '—'}」。\n紀錄不會刪除，只是改看另一個人的。`)) return;
    await db.signOut();
    location.reload();
  };
}

/* -------------------------------- boot ---------------------------------- */

wireCamera();

$('#tabbar').addEventListener('click', (ev) => {
  const t = ev.target.closest('[data-route]');
  if (t) go(t.dataset.route);
});

$('#btn-theme').addEventListener('click', async () => {
  const next = document.body.dataset.theme === 'dark' ? 'light' : 'dark';
  document.body.dataset.theme = next;
  document.querySelector('meta[name=theme-color]').content = next === 'dark' ? '#080b10' : '#f3f6fa';
  await db.setKV('theme', next);
});

document.addEventListener('click', (ev) => {
  if (ev.target.closest('[data-act="close-sheet"]')) closeSheet();
});
document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') closeSheet(); });

/** Everything that needs to know whose records these are. */
async function startApp() {
  await loadState();
  paintUserButton();
    setPill(cloudReady() ? 'ready' : 'error', cloudReady() ? '雲端辨識就緒' : '未設定辨識服務');
    const restored = await restorePendingScan();
    const fromHash = location.hash.slice(1);
    go(restored ? 'scan' : (ROUTES.includes(fromHash) ? fromHash : 'today'));
    if (restored) toast('已還原剛才選的照片', 'ok');
    // expose for console debugging / future app shell
    window.__kcal = { S, db, N, matchFood, fitPhoto };
}

(async function boot() {
  try {
    await N.loadFoods();
    await db.restoreUser();
    // With Firebase configured and nobody chosen, the app cannot know which
    // records to load, so it asks before doing anything else.
    if (firebaseConfigured() && !db.currentUser()) { showSignin(); return; }
    // startApp awaits the first Firestore read, which is seconds on a phone.
    // Without this the reload path shows the shell around an empty page, which
    // is the same bug the sign-in path had.
    $('#view').innerHTML = '<div class="card"><div class="empty"><span class="e-ico">◌</span>載入紀錄中…</div></div>';
    await startApp();
  } catch (e) {
    $('#view').innerHTML = `<div class="card"><h2>啟動失敗</h2><p class="hint">${esc(e.message)}</p></div>`;
  }
})();
