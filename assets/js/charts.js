/**
 * charts.js — dependency-free SVG charts, so the site stays fully static and
 * works offline once cached.
 */

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/**
 * Daily bars with a goal line.
 * @param {Array<{label:string, value:number}>} data
 * @param {number} goal
 */
export function barChart(data, goal, { height = 170, unit = 'kcal' } = {}) {
  if (!data.length) return emptyBox('還沒有資料');
  const W = Math.max(280, data.length * 26);
  const H = height;
  const padB = 20, padT = 10;
  const max = Math.max(goal * 1.25, ...data.map((d) => d.value), 1);
  const scale = (v) => (H - padB - padT) * (v / max);
  const bw = Math.max(6, (W / data.length) * 0.56);
  const step = W / data.length;

  const bars = data.map((d, i) => {
    const h = scale(d.value);
    const x = i * step + (step - bw) / 2;
    const y = H - padB - h;
    const cls = d.value === 0 ? 'empty' : d.value > goal ? 'over' : '';
    return `<rect class="bar-r ${cls}" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(2, h).toFixed(1)}" rx="3"><title>${esc(d.label)} — ${Math.round(d.value)} ${unit}</title></rect>`;
  }).join('');

  const gy = H - padB - scale(goal);
  const labels = data.map((d, i) => (data.length <= 16 || i % Math.ceil(data.length / 12) === 0
    ? `<text x="${(i * step + step / 2).toFixed(1)}" y="${H - 6}" text-anchor="middle">${esc(d.label)}</text>` : '')).join('');

  return `<svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" style="height:${H}px">
    <line class="grid-line" x1="0" y1="${H - padB}" x2="${W}" y2="${H - padB}"></line>
    ${goal > 0 ? `<line class="goal-line" x1="0" y1="${gy.toFixed(1)}" x2="${W}" y2="${gy.toFixed(1)}"></line>` : ''}
    ${bars}${labels}
  </svg>
  ${goal > 0 ? `<div class="legend"><span><i style="background:var(--accent)"></i>達標內</span><span><i style="background:var(--danger)"></i>超過目標</span><span><i style="background:var(--accent-2)"></i>目標 ${Math.round(goal)} ${unit}</span></div>` : ''}`;
}

/** Horizontal stacked bar, used for macro split and expense categories. */
export function stackedBar(parts, { showLegend = true } = {}) {
  const total = parts.reduce((s, p) => s + p.value, 0);
  if (!total) return emptyBox('還沒有資料');
  const segs = parts.filter((p) => p.value > 0).map(
    (p) => `<span style="width:${((p.value / total) * 100).toFixed(2)}%;background:${p.color}" title="${esc(p.label)} ${((p.value / total) * 100).toFixed(0)}%"></span>`,
  ).join('');
  const legend = showLegend ? `<div class="legend">${parts.filter((p) => p.value > 0).map(
    (p) => `<span><i style="background:${p.color}"></i>${esc(p.label)} ${((p.value / total) * 100).toFixed(0)}%${p.suffix ? ` · ${esc(p.suffix)}` : ''}</span>`,
  ).join('')}</div>` : '';
  return `<div class="stacked">${segs}</div>${legend}`;
}

/** Ranked list with inline proportion bars. */
export function rankList(rows, { unit = '', max = null } = {}) {
  if (!rows.length) return emptyBox('還沒有資料');
  const m = max ?? Math.max(...rows.map((r) => r.value), 1);
  return `<div class="rank">${rows.map((r) => `
    <div class="rank-row">
      <span>${esc(r.label)}</span>
      <div class="bar"><i style="width:${((r.value / m) * 100).toFixed(1)}%;${r.color ? `background:${r.color}` : ''}"></i></div>
      <b style="font-family:var(--mono);font-size:.8rem">${r.display ?? Math.round(r.value)}${unit}</b>
    </div>`).join('')}</div>`;
}

export function emptyBox(text, ico = '○') {
  return `<div class="empty"><span class="e-ico">${ico}</span>${esc(text)}</div>`;
}

/** Stroke-dasharray pair for the calorie ring (r = 68 in the markup). */
export function ringDash(ratio, r = 68) {
  const c = 2 * Math.PI * r;
  const v = Math.max(0, Math.min(1, ratio)) * c;
  return `${v.toFixed(1)} ${(c - v).toFixed(1)}`;
}
