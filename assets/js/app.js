/**
 * app.js — UI, routing and state.
 */

import * as db from './db.js';
import * as N from './nutrition.js';
import { ENGINES, initEngine, analyzePhoto, scanDishes, analyzeRemote, setCloud, cloudReady, onVision, visionState, clearModelCache, runSelftest, matchFood } from './vision.js';
import { barChart, stackedBar, rankList, emptyBox, ringDash } from './charts.js';

/* ------------------------------ utilities ------------------------------ */

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const bindsOf = (root) => Object.fromEntries($$('[data-bind]', root).map((el) => [el.dataset.bind, el]));
/**
 * The in-flight load marker lives in localStorage, not IndexedDB, specifically
 * because it has to be written and cleared SYNCHRONOUSLY. Clearing it happens on
 * pagehide, where an async IndexedDB transaction can easily not commit before
 * the page is gone -- which made every ordinary "user switched away mid-download"
 * look like a crash.
 */
const ATTEMPT_KEY = 'kcal.engineAttempt';
const CRASHES_KEY = 'kcal.engineCrashes';
const markAttempt = (engineId) => {
  try { localStorage.setItem(ATTEMPT_KEY, JSON.stringify({ engineId, ts: Date.now() })); } catch { /* private mode */ }
};
const clearAttempt = () => { try { localStorage.removeItem(ATTEMPT_KEY); } catch { /* ignore */ } };
const readAttempt = () => {
  try { return JSON.parse(localStorage.getItem(ATTEMPT_KEY) || 'null'); } catch { return null; }
};
const readCrashes = () => Number(localStorage.getItem(CRASHES_KEY) || 0) || 0;
const writeCrashes = (n) => { try { localStorage.setItem(CRASHES_KEY, String(n)); } catch { /* ignore */ } };

const startOfDay = (d = new Date()) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x.getTime(); };
const dayKey = (ts) => new Date(ts).toLocaleDateString('sv-SE'); // YYYY-MM-DD
const fmtMoney = (n) => `${S.profile.currency}${Math.round(n).toLocaleString('zh-TW')}`;
const fmtTime = (ts) => new Date(ts).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false });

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
  engineId: 'none',
  engineCached: null,   // tier whose weights are known to be in Cache Storage
  engineCrash: null,    // {engineId, count} when a previous load never returned
  engineError: null,    // last engine error, kept visible instead of only in a toast
  engineCrashes: 0,     // how many loads have been killed outright
  entries: [],
  statsRange: 30,
  logFilter: 'all',
  logQuery: '',
  progress: null,   // last download-progress event, so the bar survives navigation
  scan: { blob: null, url: null, items: [], meta: null, busy: false, stream: null },
};

async function loadState() {
  S.profile = { ...N.DEFAULT_PROFILE, ...(await db.getKV('profile', {})) };
  S.engineId = await db.getKV('engineId', 'none');
  S.engineCached = await db.getKV('engineCached', null);
  N.setRecogniseScope(await db.getKV('recogniseScope', 'core'));
  // Persisted so it survives every reload -- this is the "permanent login".
  setCloud(await db.getKV('cloud', {}));

  // An attempt marker still present means the previous load never returned --
  // the page died while the runtime was allocating the model. Do not auto-retry.
  // A marker found HERE means the previous load never returned and the page did
  // not get the chance to clear it -- so this boot follows a kill, not a normal
  // navigation (pagehide clears it on the way out, see below).
  //
  // Earlier this also resurrected the banner on every later boot while
  // engineCrashes stayed above zero, which left the app permanently refusing to
  // load with nothing but '上次載入中斷' on screen. The count is now only used
  // for the wording and for giving up on auto-load after repeated kills.
  const attempt = readAttempt();
  S.engineCrashes = readCrashes();
  if (attempt?.engineId) {
    S.engineCrashes += 1;
    writeCrashes(S.engineCrashes);
    clearAttempt();
    S.engineCrash = { engineId: attempt.engineId, count: S.engineCrashes };
    // A tier that just killed the page should not be the one we come back to.
    if (attempt.engineId !== 'none') {
      S.engineId = 'none';
      await db.setKV('engineId', 'none');
    }
  }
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
    return `<div class="entry" data-id="${e.id}">
      <div class="entry-thumb">${cat.ico}</div>
      <div class="entry-main"><b>${esc(e.title || cat.zh)}</b><small>${fmtTime(e.ts)} · ${cat.zh}${e.note ? ` · ${esc(e.note)}` : ''}</small></div>
      <div class="entry-right"><b>${fmtMoney(e.amount || 0)}</b><small>支出</small></div>
      <button class="icon-btn entry-del" data-del="${e.id}" aria-label="刪除">✕</button>
    </div>`;
  }
  const names = (e.items || []).map((i) => i.name).join('、');
  return `<div class="entry" data-id="${e.id}">
    <div class="entry-thumb">${e.source === 'ai' ? '📷' : '🍱'}</div>
    <div class="entry-main"><b>${esc(e.title || names || '一餐')}</b><small>${fmtTime(e.ts)} · ${esc(names) || '—'}${e.amount ? ` · ${fmtMoney(e.amount)}` : ''}</small></div>
    <div class="entry-right"><b>${Math.round(e.kcal || 0)}</b><small>kcal</small></div>
    <button class="icon-btn entry-del" data-del="${e.id}" aria-label="刪除">✕</button>
  </div>`;
}

function wireEntryList(el) {
  el.addEventListener('click', async (ev) => {
    const id = ev.target.closest('[data-del]')?.dataset.del;
    if (!id) return;
    await db.deleteEntry(id);
    await refreshEntries();
    toast('已刪除', 'ok');
    go(S.route);
  });
}

/* ------------------------------- scan page ----------------------------- */

RENDERERS.scan = (b, root) => {
  renderEngineGrid(b.engineGrid);
  paintEngineCard(b);
  paintProgress(b);
  // Entering the photo page is the clearest signal that the engine is wanted.
  autoLoadEngine();

  const fileInput = b.fileInput;
  const dz = b.dropzone;

  root.addEventListener('click', async (ev) => {
    const act = ev.target.closest('[data-act]')?.dataset.act;
    if (act === 'pick') fileInput.click();
    if (act === 'camera') startCamera(b);
    if (act === 'camera-off') stopCamera(b);
    if (act === 'shutter') await shutter(b);
    if (act === 'reanalyze') await runAnalysis(b);
    if (act === 'scan-dishes') await runDishScan(b);
    if (act === 'cloud-analyze') await runCloudScan(b);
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
  if (b.scanBtn) b.scanBtn.hidden = false;
  if (b.cloudBtn) b.cloudBtn.hidden = !cloudReady();
}

/**
 * Scan the photo as tiles so a tray of several dishes becomes several items.
 *
 * Separate from the normal pass on purpose: it runs the image encoder once per
 * tile, which is around 0.5 s each without WebGPU, against 0.5 s total for the
 * single-pass version. The whole-image pass genuinely cannot do this -- on a
 * real four-dish tray its best answer was 「其他／綜合餐點」, which is right and
 * useless.
 */
async function runDishScan(b) {
  if (!S.scan.blob) { toast('請先選一張照片', 'err'); return; }
  if (!visionState().ready) { toast('模型尚未載入', 'err'); return; }
  const bb = bindsOf($('#view'));
  bb.resultCard.hidden = false;
  bb.candidates.innerHTML = `<div class="empty"><span class="e-ico">◌</span>逐區掃描中…沒有 WebGPU 的裝置約需 5 秒</div>`;
  bb.portion.innerHTML = ''; bb.totals.innerHTML = '';
  try {
    const { dishes, meta } = await scanDishes(S.scan.blob);
    if (!dishes.length) {
      bb.candidates.innerHTML = emptyBox('每個區域都被判定為非食物，試試拍近一點', '⚠');
      return;
    }
    S.scan.items = dishes.map((d) => ({
      food: d.food,
      score: d.score,
      region: d.region,
      portion: {
        container: N.reconcileContainer(d.food, d.container?.id) || N.defaultPortion(d.food).container,
        fill: d.fill?.id || N.defaultPortion(d.food).fill,
        servings: 1,
      },
      alternatives: d.alternatives,
    }));
    S.scan.meta = {
      ms: meta.ms,
      device: visionState().device,
      engine: `siglip · ${meta.grid}×${meta.grid} 逐區掃描`,
      scanNote: `${meta.regions} 個區域中，${meta.foodRegions} 個有食物、${meta.rejected} 個判定為非食物（牆面、桌面等），列出 ${dishes.length} 道。`
        + '品項常有偏差（炒高麗菜可能被讀成泡菜），每一項下拉選單最上面就是該區域的前三名候選，可直接改。'
        + '相鄰區域有時會把同一道菜報兩次 —— 這是刻意保守的取捨，寧可多列讓你按 ✕ 刪掉，也不要漏掉一整道菜。',
    };
    renderResults(bindsOf($('#view')));
  } catch (e) {
    bb.candidates.innerHTML = emptyBox(`掃描失敗：${e.message}`, '⚠');
  }
}

function renderEngineGrid(el) {
  if (!el) return;
  el.innerHTML = ENGINES.map((e) => `
    <button class="engine-opt ${e.id === S.engineId ? 'is-active' : ''}" data-engine="${e.id}">
      <span class="eo-radio"></span>
      <span class="eo-body">
        <span class="eo-title">${esc(e.name)} <span class="badge ${e.badge}">${e.badge === 'rec' ? '建議' : e.badge === 'gpu' ? 'WebGPU' : '必備'}</span></span>
        <span class="eo-desc">${esc(e.desc)}</span>
        <span class="eo-meta">${esc(e.size)}${e.vlmId ? ` · ${esc(e.vlmId.split('/').pop())}` : ''}</span>
        ${tierTooBig(e) ? `<span class="eo-meta" style="color:var(--danger)">⚠ 這台裝置記憶體約 ${navigator.deviceMemory} GB，這一檔需要 ${e.needGB} GB 以上，載入可能讓分頁被回收</span>` : ''}
      </span>
    </button>`).join('');
  el.onclick = (ev) => {
    const id = ev.target.closest('[data-engine]')?.dataset.engine;
    if (!id || id === S.engineId) return;
    // Paint first, persist second. The selection has to land in the DOM in the
    // same tick as the tap -- awaiting IndexedDB before touching the DOM makes
    // the UI lag behind the tap for as long as the write takes.
    S.engineId = id;
    S.engineCrash = null;   // an explicit tap is consent to try again
    db.setKV('engineCrashes', 0).catch(() => {});
    $$('.engine-opt', el).forEach((o) => o.classList.toggle('is-active', o.dataset.engine === id));
    loadEngine();
    db.setKV('engineId', id).catch((e) => toast(`選擇無法保存：${e.message}`, 'err'));
  };
}

/**
 * Chip + hint for the model card. Must be re-run on every engine state change,
 * not just at page render -- the engine finishes downloading long after the
 * page was drawn, and before this was wired to the event stream the card sat on
 * "尚未載入" until you navigated away and back.
 */
function paintEngineCard(b) {
  const vs = visionState();
  if (!b || !b.engineChip) return;
  const nameOf = (id) => ENGINES.find((e) => e.id === id)?.name || '—';
  const chosen = ENGINES.find((e) => e.id === S.engineId) || ENGINES[0];
  const pending = vs.pendingEngineId ? ENGINES.find((e) => e.id === vs.pendingEngineId) : null;

  if (vs.loading && vs.ready) {
    // An engine is already usable; this is a background upgrade.
    b.engineChip.textContent = `可用（${nameOf(vs.activeEngineId)}）· 下載「${pending?.name ?? chosen.name}」中`;
    b.engineChip.className = 'chip warn';
  } else if (vs.loading) {
    b.engineChip.textContent = `載入「${pending?.name ?? chosen.name}」中…`;
    b.engineChip.className = 'chip warn';
  } else if (vs.ready) {
    b.engineChip.textContent = `已就緒 · ${vs.device === 'webgpu' ? 'WebGPU' : 'WASM (CPU)'}`;
    b.engineChip.className = 'chip ok';
  } else {
    b.engineChip.textContent = '尚未載入';
    b.engineChip.className = 'chip';
  }

  if (!b.engineHint) return;

  if (S.engineCrash && !vs.ready && !vs.loading) {
    const crashed = ENGINES.find((e) => e.id === S.engineCrash.engineId);
    b.engineChip.textContent = '上次載入中斷';
    b.engineChip.className = 'chip warn';
    b.engineHint.innerHTML =
      `上次載入 <b>${esc(crashed?.name ?? S.engineCrash.engineId)}</b> 時被中斷`
      + `（累計 ${S.engineCrash.count} 次）—— 這次開機時發現上一輪的載入紀錄還留著，代表它沒有正常結束。`
      + '<br>模型是在下載結束、建立推論 session 的那一刻才整個進記憶體，記憶體不足的裝置會剛好在那裡被回收，'
      + '而且這種回收不會留下任何錯誤訊息。所以這次不自動重試，免得一直重載。'
      + (S.engineId === 'none' && S.engineCrash.engineId !== 'none'
        ? '<br>已幫你切回最省記憶體的<b>基礎</b>檔位。' : '')
      + '<br><button class="btn btn-sm btn-primary" data-load-engine style="margin-top:8px">載入「'
      + esc((ENGINES.find((e) => e.id === S.engineId) || ENGINES[0]).name) + '」</button>'
      + ' <button class="btn btn-sm btn-ghost" data-act="selftest" style="margin-top:8px">連線自我檢測</button>';
    b.engineHint.querySelector('[data-load-engine]')?.addEventListener('click', async () => {
      S.engineCrash = null;
      loadEngine();
    });
    b.engineHint.querySelector('[data-act="selftest"]')?.addEventListener('click', () => {
      toast('檢測中…結果顯示在設定頁');
      runSelftest();
    });
    return;
  }

  if (vs.loading) {
    b.engineHint.innerHTML = `正在背景下載 <b>${esc(pending?.name ?? chosen.name)}</b>（${esc(pending?.size ?? chosen.size)}）。`
      + '切到別的頁面不會中斷，已下載完成的檔案也會留在快取，中途離開下次接續。'
      + (vs.ready ? `目前仍可用 <b>${esc(nameOf(vs.activeEngineId))}</b> 辨識。` : '');
  } else if (vs.ready) {
    b.engineHint.innerHTML = `目前引擎：<b>${esc(nameOf(vs.activeEngineId))}</b>${vs.vlm ? `（含 ${esc(vs.vlm.split('/').pop())}）` : ''}。`
      + (vs.device === 'wasm' ? '這台裝置沒有 WebGPU，改用 CPU 推論，速度會慢不少。' : '')
      + (S.engineId !== vs.activeEngineId ? ' <button class="btn btn-sm btn-primary" data-load-engine style="margin-left:6px">載入已選的檔位</button>' : '');
  } else {
    const conn = navigator.connection;
    const metered = !!(conn && (conn.saveData || /^((slow-)?2g|3g)$/.test(conn.effectiveType || '')));
    b.engineHint.innerHTML = `已選擇 <b>${esc(chosen.name)}</b>（${esc(chosen.size)}）。權重下載一次後會留在瀏覽器快取、離線可用。`
      + (metered ? '<br>這個連線被回報為計量／省流量，所以沒有自動開始下載。' : '')
      + (S.engineError ? `<br><b style="color:var(--danger)">上次失敗：${esc(S.engineError)}</b>` : '')
      + ' <button class="btn btn-sm btn-primary" data-load-engine style="margin-left:6px">載入模型</button>'
      + ' <button class="btn btn-sm btn-ghost" data-act="selftest" style="margin-left:6px">連線自我檢測</button>';
  }
  b.engineHint.querySelector('[data-load-engine]')?.addEventListener('click', loadEngine);
  b.engineHint.querySelector('[data-act="selftest"]')?.addEventListener('click', () => {
    if (b.selftestOut) b.selftestOut.innerHTML = '<p class="hint">檢測中…（最多約 20 秒）</p>';
    else toast('檢測中…結果會顯示在設定頁');
    runSelftest();
  });
}

const fmtMB = (bytes) => `${(bytes / 1048576).toFixed(bytes > 104857600 ? 0 : 1)} MB`;

/**
 * Render the worker's dependency check.
 *
 * This exists because the engine failing is not observable from here: the
 * library CDN, the weight host, WebGPU and Cache Storage are four independent
 * things that all look like "no model will load", and only the device that
 * fails can tell them apart. The output is meant to be screenshotted and sent.
 */
function renderSelftest(m, b) {
  const box = b?.selftestOut;
  if (!box) return;
  const row = (s) => {
    const mark = s.ok ? '✓' : (s.soft ? '—' : '✗');
    const colour = s.ok ? 'var(--accent)' : (s.soft ? 'var(--text-faint)' : 'var(--danger)');
    const tail = [
      s.status ? `HTTP ${s.status}` : '',
      s.ms != null ? `${s.ms} ms` : '',
      s.error ? esc(s.error) : '',
    ].filter(Boolean).join(' · ');
    return `<div class="entry" style="align-items:flex-start">
      <div class="entry-thumb" style="color:${colour};font-weight:900">${mark}</div>
      <div class="entry-main">
        <b>${esc(s.name)}</b>
        <small>${esc(s.detail || '')}${tail ? ` · ${tail}` : ''}</small>
      </div>
    </div>`;
  };
  const hardFails = m.steps.filter((s) => !s.ok && !s.soft);
  box.innerHTML = `<div class="entry-list" style="margin-top:12px">${m.steps.map(row).join('')}</div>`
    + `<p class="hint">${hardFails.length
      ? `<b style="color:var(--danger)">${hardFails.length} 項失敗：${hardFails.map((s) => esc(s.name + (s.detail ? ` (${s.detail})` : ''))).join('、')}</b>`
        + '<br>把這張畫面截圖給我，我就能知道是哪一段斷掉。'
      : '全部通過。若模型仍載入不了，問題在下載過程而非連線本身，請貼出載入時顯示的錯誤訊息。'}</p>`;
  toast(hardFails.length ? `自我檢測：${hardFails.length} 項失敗` : '自我檢測：全部通過', hardFails.length ? 'err' : 'ok');
}

/** Paint the download bar from the last progress event seen. */
function paintProgress(b) {
  const box = b?.engineProgress;
  if (!box) return;
  const p = S.progress;
  if (!p) { box.hidden = true; return; }
  box.hidden = false;
  box.querySelector('i').style.width = `${Math.max(2, p.pct || 0)}%`;
  // The step counter matters: a two-part load restarts the bar at the boundary,
  // and without "1/2" / "2/2" that reads as the bar jumping around at random.
  const step = p.steps > 1 ? `步驟 ${p.step}/${p.steps} · ` : '';
  const what = p.model
    || ({ vlm: '進階模型', text: '標籤編碼器', embed: '編碼標籤文字', base: '影像編碼器' }[p.phase] || '模型');
  const pct = p.pct == null ? '' : ` ${Math.round(p.pct)}%`;
  const bytes = p.total ? ` · ${fmtMB(p.loaded)} / ${fmtMB(p.total)}` : '';
  const files = p.files ? ` · 檔案 ${p.done}/${p.files}` : '';
  box.querySelector('small').textContent = `${step}${what}${pct}${bytes}${files}`;
}

/**
 * Load the chosen tier, with a crash-loop breaker around it.
 *
 * ONNX Runtime materialises the whole model when it creates the session, which
 * is at the END of the download -- so peak memory lands exactly on "finished
 * loading". iOS evicts the tab at that peak and reloads it, and once auto-load
 * existed, the reload started the same load again and hit the same peak: a
 * one-off crash became an endless reload loop.
 *
 * So an attempt marker is written (and awaited, so it is durable) BEFORE the
 * heavy work and cleared on success. A marker still present at boot means the
 * previous attempt never returned -- the page died mid-load -- and auto-load
 * stays off until the user asks for it explicitly.
 */
async function loadEngine() {
  markAttempt(S.engineId);
  try {
    await initEngine(S.engineId);
    S.engineCached = S.engineId;
    S.engineCrash = null;
    S.engineCrashes = 0;
    clearAttempt();
    writeCrashes(0);
    await db.setKV('engineCached', S.engineId).catch(() => {});
    toast('模型已就緒', 'ok');
    return true;
  } catch (e) {
    // A load that fails with an actual error is not a kill: it returned.
    clearAttempt();
    toast(e.message, 'err');
    return false;
  }
}

/**
 * Bring the chosen tier up without the user having to press anything.
 *
 * Refuses after a crash, refuses on a metered connection for a first download,
 * and refuses a tier this device does not have the memory for. Auto-starting
 * something that may kill the page is how the reload loop happened.
 */
function autoLoadEngine() {
  const vs = visionState();
  if (vs.ready || vs.loading) return false;
  if (S.engineCrash) return false;
  const eng = ENGINES.find((e) => e.id === S.engineId) || ENGINES[0];
  if (tierTooBig(eng)) return false;
  const conn = navigator.connection;
  const metered = !!(conn && (conn.saveData || /^((slow-)?2g|3g)$/.test(conn.effectiveType || '')));
  if (S.engineCached !== S.engineId && metered) return false;
  loadEngine();
  return true;
}

/**
 * Whether this tier is beyond what the device can hold.
 *
 * navigator.deviceMemory is a coarse, rounded-down figure and Safari does not
 * expose it at all, so this can only catch the clear-cut cases. It is still
 * worth having: loading a 1.8 GB VLM on a 2 GB phone does not fail with an
 * error, it takes the whole tab down.
 */
function tierTooBig(eng) {
  const gb = navigator.deviceMemory;
  if (!gb || !eng.needGB) return false;
  return gb < eng.needGB;
}

/* --------------------------- photo -> analysis -------------------------- */

async function handlePhoto(file, b) {
  let blob;
  try {
    blob = await downscale(file, 896);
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

  if (!visionState().ready) {
    if (S.engineCrash) {
      // Do not auto-load after a crash even here: the photo is saved, but
      // retrying would just reload the page again. Let the card's buttons decide.
      toast('上次載入模型時分頁被回收，請先在上方選擇引擎', 'err');
      return;
    }
    toast('正在載入模型，完成後自動開始辨識');
    if (!await loadEngine()) return;
  }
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

async function runAnalysis(b) {
  const bb = bindsOf($('#view'));
  bb.resultCard.hidden = false;
  bb.candidates.innerHTML = `<div class="empty"><span class="e-ico">◌</span>辨識中…</div>`;
  bb.portion.innerHTML = ''; bb.totals.innerHTML = '';
  try {
    const out = await analyzePhoto(S.scan.blob);
    S.scan.meta = out.meta;
    const top = out.candidates[0];
    if (!top) { bb.candidates.innerHTML = emptyBox('沒有辨識到食物，試試手動新增'); return; }
    S.scan.items = [{
      food: top.food,
      score: top.score,
      portion: { ...out.portion },
      alternatives: out.candidates.slice(0, 6),
    }];
    renderResults(bindsOf($('#view')));
  } catch (e) {
    bb.candidates.innerHTML = emptyBox(`辨識失敗：${e.message}`, '⚠');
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
    b.candidates.innerHTML = `<p class="hint" style="margin:0">${esc(m.scanNote)}</p>`;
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
      <select class="input" data-food="${idx}">
        <optgroup label="辨識候選">
          ${(it.alternatives || []).map((a) => `<option value="${a.food.id}" ${a.food.id === it.food.id ? 'selected' : ''}>${esc(a.food.zh)} — ${(a.score * 100).toFixed(0)}%</option>`).join('')}
        </optgroup>
        ${N.CATEGORIES.map((cg) => {
    const rows = N.foods().filter((f) => (f.custom ? 'custom' : f.cat) === cg.id);
    return rows.length ? `<optgroup label="${esc(cg.zh)}">${rows.map((f) => `<option value="${f.id}" ${f.id === it.food.id ? 'selected' : ''}>${esc(f.zh)}</option>`).join('')}</optgroup>` : '';
  }).join('')}
      </select>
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
    <p class="hint" style="margin:0" data-basis="${idx}">估算依據：${esc(basis)} → <b>${mac.kcal} kcal</b></p>
  </div>`;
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
    const idx = Number(t.dataset.food ?? t.dataset.container ?? t.dataset.fill ?? -1);
    if (idx < 0) return;
    const it = S.scan.items[idx];
    if (t.dataset.food) {
      it.food = N.getFood(t.value);
      it.portion = { ...N.defaultPortion(it.food), servings: it.portion.servings };
      it.manualGrams = null;
    }
    if (t.dataset.container) { it.portion.container = t.value; it.manualGrams = null; }
    if (t.dataset.fill) { it.portion.fill = t.value; it.manualGrams = null; }
    rerenderItem(idx);
  };

  b.portion.oninput = (ev) => {
    const t = ev.target;
    if (t.dataset.serv !== undefined) {
      const idx = Number(t.dataset.serv);
      S.scan.items[idx].portion.servings = Number(t.value);
      S.scan.items[idx].manualGrams = null;
      $(`[data-servout="${idx}"]`, b.portion).textContent = `${t.value} 份`;
      syncGrams(idx, b);
    }
    if (t.dataset.grams !== undefined) {
      const idx = Number(t.dataset.grams);
      S.scan.items[idx].manualGrams = Number(t.value);
      $(`[data-gramout="${idx}"]`, b.portion).textContent = `${t.value} g`;
      paintBasis(idx, b);
      paintTotals(b);
    }
  };

  b.portion.onclick = (ev) => {
    const r = ev.target.closest('[data-remove]');
    if (!r) return;
    S.scan.items.splice(Number(r.dataset.remove), 1);
    renderResults(b);
  };
}

const gramsOf = (it) => it.manualGrams ?? N.estimateGrams(it.food, it.portion).grams;

function syncGrams(idx, b) {
  const it = S.scan.items[idx];
  const g = N.estimateGrams(it.food, it.portion).grams;
  const slider = $(`[data-grams="${idx}"]`, b.portion);
  if (slider) slider.value = g;
  $(`[data-gramout="${idx}"]`, b.portion).textContent = `${g} g`;
  paintBasis(idx, b);
  paintTotals(b);
}

function paintBasis(idx, b) {
  const it = S.scan.items[idx];
  const g = gramsOf(it);
  const mac = N.macrosFor(it.food, g);
  const basis = it.manualGrams ? '手動調整重量' : N.estimateGrams(it.food, it.portion).basis;
  const el = $(`[data-basis="${idx}"]`, b.portion);
  if (el) el.innerHTML = `估算依據：${esc(basis)} → <b>${mac.kcal} kcal</b>`;
}

function currentItems() {
  return S.scan.items.map((it) => {
    const grams = gramsOf(it);
    const mac = N.macrosFor(it.food, grams);
    return { foodId: it.food.id, name: it.food.zh, grams, ...mac, portion: { ...it.portion } };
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

async function startCamera(b) {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 } },
      audio: false,
    });
    S.scan.stream = stream;
    // Unhide BEFORE play(). iOS Safari rejects play() on a video that is not
    // being rendered, so doing this in the other order made every attempt land
    // in the catch below and report the camera as broken.
    b.cameraLive.hidden = false;
    b.video.srcObject = stream;
    await b.video.play();
    // Dimensions are not available until metadata arrives; the shutter needs them.
    if (!b.video.videoWidth) {
      await new Promise((res) => {
        const t = setTimeout(res, 3000);
        b.video.addEventListener('loadedmetadata', () => { clearTimeout(t); res(); }, { once: true });
      });
    }
    b.cameraLive.scrollIntoView({ block: 'center', behavior: 'smooth' });
  } catch (e) {
    stopCamera(b);
    toast(`無法開啟相機：${e.message || e}。改用「從圖庫選擇」。`, 'err');
  }
}

function stopCamera(b) {
  S.scan.stream?.getTracks().forEach((t) => t.stop());
  S.scan.stream = null;
  if (b.video) b.video.srcObject = null;
  if (b.cameraLive) b.cameraLive.hidden = true;
}

async function shutter(b) {
  const v = b.video;
  if (!v?.videoWidth) { toast('相機還沒準備好，再試一次', 'err'); return; }
  try {
    const blob = await drawToBlob(v.videoWidth, v.videoHeight, (ctx, w, h) => ctx.drawImage(v, 0, 0, w, h), 0.9);
    stopCamera(b);
    await handlePhoto(blob, b);
  } catch (e) {
    toast(`拍攝失敗：${e.message || e}`, 'err');
  }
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
async function downscale(file, maxEdge) {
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
  return drawToBlob(w, h, draw);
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
function mountPicker(domId, { selectedId = null, onPick = () => {} } = {}) {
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
    if (q.value.trim() && first) select(first.dataset.pick);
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
      <button class="btn btn-primary btn-sm" id="${domId}-cf-save" style="margin-top:10px">新增並選用</button>
    </details>`;
}

function mountCustomFood(domId, onCreated) {
  const basis = $(`#${domId}-cf-basis`);
  const serveWrap = $(`#${domId}-cf-serve-wrap`);
  const syncBasis = () => { serveWrap.hidden = basis.value !== 'serving'; };
  basis.addEventListener('change', syncBasis);
  syncBasis();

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
 * Recognise through the Lambda proxy.
 *
 * This replaces the identification step only. Grams still come from the
 * container/fill geometry and calories from foods.json, so the calibrated part
 * of the app is untouched and a remote outage degrades to the local engine
 * rather than to nothing.
 */
async function runCloudScan(b) {
  if (!S.scan.blob) { toast('請先選一張照片', 'err'); return; }
  if (!cloudReady()) { toast('請先在設定頁填入端點與 token', 'err'); return; }
  const bb = bindsOf($('#view'));
  bb.resultCard.hidden = false;
  bb.candidates.innerHTML = `<div class="empty"><span class="e-ico">☁</span>雲端辨識中…</div>`;
  bb.portion.innerHTML = ''; bb.totals.innerHTML = '';
  try {
    const { dishes, unmatched, meta } = await analyzeRemote(S.scan.blob);
    if (!dishes.length) {
      bb.candidates.innerHTML = emptyBox(
        unmatched.length
          ? `雲端讀到「${unmatched.join('、')}」，但資料庫沒有對應品項。可以在「再加一項」裡自己新增。`
          : '雲端沒有辨識到食物', '☁');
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
    S.scan.meta = {
      ms: meta.ms,
      device: '雲端',
      engine: (meta.model || '').split('.').pop() || 'bedrock',
      scanNote: `雲端辨識出 ${dishes.length} 道菜${usage}。`
        + (unmatched.length ? `另外讀到「${unmatched.join('、')}」但資料庫沒有對應品項，沒有列入 —— 硬套相近品項會把錯的營養值算進去。` : '')
        + '分量與熱量仍由本機的容器幾何與營養表計算，模型只負責認菜。'
        + dishes.filter((d) => d.note).map((d) => `<br>· ${esc(d.food.zh)}：${esc(d.note)}`).join(''),
    };
    renderResults(bindsOf($('#view')));
  } catch (e) {
    bb.candidates.innerHTML = emptyBox(`雲端辨識失敗：${e.message}`, '⚠');
    toast(`雲端失敗，可改用本機引擎：${e.message}`, 'err');
  }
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

  renderEngineGrid(b.engineGrid);
  paintEngineCard(b);
  paintProgress(b);

  const paintScope = () => {
    const n = N.promptFoods().length, total = N.baseFoods().length;
    b.scopeSelect.value = N.recogniseScope();
    b.scopeHint.textContent =
      `目前每張照片會比對 ${n} 個品項（資料庫共 ${total} 項，另有自訂品項可手動選）。`
      + 'SigLIP 每個候選標籤都要跑一次文字編碼，所以這個數字直接決定辨識速度；'
      + '沒有 WebGPU 的裝置退回單執行緒 WASM，選「完整」會明顯變慢。';
  };
  paintScope();
  b.scopeSelect.addEventListener('change', async () => {
    N.setRecogniseScope(b.scopeSelect.value);
    await db.setKV('recogniseScope', b.scopeSelect.value);
    paintScope();
    // The label embeddings are built from this set, so they have to be redone.
    if (visionState().ready || visionState().loading) {
      toast('比對範圍已變更，正在重新編碼標籤…');
      loadEngine();
    } else {
      toast('已更新比對範圍', 'ok');
    }
  });

  const paintCloud = async () => {
    const cfg = await db.getKV('cloud', {});
    b.cloudEndpoint.value = cfg.endpoint || '';
    b.cloudToken.value = cfg.token || '';
    const on = cloudReady();
    b.cloudChip.textContent = on ? '已設定' : '未設定';
    b.cloudChip.className = on ? 'chip ok' : 'chip';
    b.cloudHint.innerHTML = on
      ? '拍照頁會出現「☁ 雲端辨識」按鈕。模型只負責認菜，分量與熱量仍由本機計算。'
        + '<br><b>照片會上傳到你自己的 AWS 處理</b> —— 本機引擎仍可用，兩者隨時可切換。'
      : '先在專案的 <code>server/cloudflare/</code> 部署 Worker（見該目錄的 README），把它印出的網址與你設進 <code>APP_TOKEN</code> 的那一串貼進上面兩格。'
        + '<br>token 只存在這台裝置的瀏覽器裡，不會進 git、也不在公開網站的程式碼中。';
  };
  paintCloud();

  const paintCustom = () => {
    const list = N.customFoods();
    b.customCount.textContent = list.length ? `${list.length} 項` : '';
    b.customList.innerHTML = list.length ? list.map((f) => `
      <div class="entry">
        <div class="entry-thumb">✎</div>
        <div class="entry-main"><b>${esc(f.zh)}</b><small>${N.catName(f.cat)}${f.macrosUnknown ? ' · 營養素未填' : ` · P${f.p} C${f.c} F${f.f}`}</small></div>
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
    b.dataStats.textContent = `目前 ${n} 筆紀錄${u ? ` · 已用 ${(u.usage / 1048576).toFixed(1)} MB / 可用 ${(u.quota / 1073741824).toFixed(1)} GB` : ''}。匯出不含照片。`;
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
    if (act === 'clear-model-cache') { clearModelCache(); toast('已送出清除快取'); }
    if (act === 'cloud-save') {
      const endpoint = b.cloudEndpoint.value.trim();
      const token = b.cloudToken.value.trim();
      if (!/^https:\/\/.+/.test(endpoint)) { toast('端點必須是 https:// 開頭的網址', 'err'); return; }
      if (!token) { toast('請填入 token', 'err'); return; }
      setCloud({ endpoint, token });
      await db.setKV('cloud', { endpoint, token });
      await paintCloud();
      b.cloudHint.innerHTML = '測試中…';
      // A 1x1 JPEG: enough to prove the URL, CORS and the token without paying
      // for a real recognition.
      try {
        const px = await drawToBlob(1, 1, (ctx) => { ctx.fillStyle = '#888'; ctx.fillRect(0, 0, 1, 1); });
        await analyzeRemote(px, { catalog: ['白飯'], timeoutMs: 45000 });
        b.cloudHint.innerHTML = '<b style="color:var(--accent)">連線成功</b> —— 端點、CORS 與 token 都正確。';
        toast('雲端連線成功', 'ok');
      } catch (e) {
        // Kept in step with what the proxy actually returns. This used to talk
        // about Bedrock model access, which stopped being true the moment the
        // backend moved to Cloudflare -- a diagnosis pointing at the wrong
        // system costs more time than no diagnosis at all.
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
    if (act === 'selftest') {
      b.selftestOut.innerHTML = '<p class="hint">檢測中…（最多約 20 秒）</p>';
      runSelftest();
    }
  });
};

/* -------------------------------- boot ---------------------------------- */

onVision((m) => {
  const pill = $('#engine-pill'), label = $('#engine-label');
  const b = bindsOf($('#view'));

  if (m.type === 'loading') {
    S.progress = null;
    pill.dataset.state = 'loading';
    label.textContent = `下載 ${m.engine.name}…`;
  }
  if (m.type === 'progress') {
    // Kept in state so navigating away and back repaints the bar where it was
    // instead of hiding it -- the download never stopped, only the view changed.
    S.progress = m;
    pill.dataset.state = 'loading';
    label.textContent = m.pct == null ? '下載中…' : `下載 ${Math.round(m.pct)}%`;
    paintProgress(b);
  }
  if (m.type === 'infer') {
    pill.dataset.state = 'loading';
    label.textContent = `辨識 ${Math.round(m.pct)}%`;
  }
  if (m.type === 'ready') {
    S.progress = null;
    S.engineError = null;
    pill.dataset.state = 'ready';
    label.textContent = `就緒 · ${m.device === 'webgpu' ? 'WebGPU' : 'CPU'}`;
    paintProgress(b);
  }
  if (m.type === 'error') {
    S.progress = null;
    S.engineError = m.message;
    pill.dataset.state = 'error';
    label.textContent = '模型錯誤';
    paintProgress(b);
    toast(m.message, 'err');
  }
  if (m.type === 'warn') toast(m.message, 'err');
  if (m.type === 'cache-cleared') toast('模型快取已清除', 'ok');
  if (m.type === 'selftest') renderSelftest(m, b);

  // Keep the card in step with the engine. Skipped for 'progress' and 'infer'
  // so a chatty download does not rebuild the hint markup dozens of times a
  // second -- paintProgress() handles those.
  if (m.type !== 'progress' && m.type !== 'infer') paintEngineCard(b);
});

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

/**
 * Clear the in-flight load marker when the page is leaving normally.
 *
 * This is what separates "the user switched away during a 200 MB download" from
 * "the renderer was killed". pagehide runs on navigation and tab close; a
 * memory kill does not run it. Without this, closing the tab mid-download
 * looked identical to a crash and permanently disabled auto-load -- the app
 * then showed nothing but 上次載入中斷 and never loaded anything again.
 */
window.addEventListener('pagehide', () => {
  if (visionState().loading) clearAttempt();
});

(async function boot() {
  try {
    await N.loadFoods();
    await loadState();
    const restored = await restorePendingScan();
    const fromHash = location.hash.slice(1);
    go(restored ? 'scan' : (ROUTES.includes(fromHash) ? fromHash : 'today'));
    if (restored) toast('已還原剛才選的照片', 'ok');
    // expose for console debugging / future app shell
    window.__kcal = { S, db, N, matchFood };
  } catch (e) {
    $('#view').innerHTML = `<div class="card"><h2>啟動失敗</h2><p class="hint">${esc(e.message)}</p></div>`;
  }
})();
