// ETAs on the Storage and AI limits cards, plus the Storage tab's 7-day root disk chart.
// Polls /api/forecasts and /api/history and renders into its own containers, so the main
// renderers never overwrite them.
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function fmtEta(ms) {
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${Math.max(min, 1)} min`;
  const h = ms / 3_600_000;
  if (h < 48) return `${Math.round(h)} h`;
  return `${Math.round(h / 24)} days`;
}

function box(id, anchorSel, where) {
  let el = document.getElementById(id);
  if (!el) {
    const anchor = document.querySelector(anchorSel);
    if (!anchor) return null;
    el = document.createElement('div');
    el.id = id;
    el.className = 'forecasts muted';
    el.style.cssText = 'font-size:.85rem;display:flex;flex-direction:column;gap:2px;margin:6px 0';
    anchor.insertAdjacentElement(where, el);
  }
  return el;
}

function render(f) {
  const disks = box('forecast-disks', '#dirs', 'beforebegin');
  if (disks) {
    const rows = (f.disks || []).filter((d) => d.status === 'ok' && d.etaMs < 365 * 86_400_000);
    disks.innerHTML = rows.map((d) => `<div>${esc(d.mount)} full in ~${fmtEta(d.etaMs)} at the current pace</div>`).join('');
  }
  const limits = box('forecast-limits', '#limits-grid', 'afterend');
  if (limits) {
    const rows = (f.limits || []).filter((l) => l.willHit);
    limits.innerHTML = rows.map((l) => `<div>${esc(l.name)}: ${esc(l.label)} limit in ~${fmtEta(l.etaMs)} at this pace, before it resets</div>`).join('');
  }
}

let trend = null;

// Root disk % over the last week, drawn at the card's real pixel size.
function drawTrend() {
  const el = document.getElementById('disk-trend');
  if (!el || !trend || !el.offsetParent) return;
  const pts = trend.points || [];
  const meta = document.getElementById('disk-trend-meta');
  if (pts.length < 3) {
    meta.textContent = '';
    el.innerHTML = '<p class="muted small">Collecting data. The trend appears after a few hours of samples.</p>';
    return;
  }
  const w = el.clientWidth, h = Math.max(80, el.clientHeight);
  const x0 = 34, x1 = w - 8, top = 6, bottom = h - 18;
  const to = Date.now(), from = to - 7 * 86_400_000;
  const x = (t) => x0 + ((t - from) / (to - from)) * (x1 - x0);
  const y = (p) => bottom - (Math.min(100, Math.max(0, p)) / 100) * (bottom - top);
  let svg = `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="Root disk usage over 7 days">`;
  for (const p of [0, 50, 100]) svg += `<line class="grid" x1="${x0}" x2="${x1}" y1="${y(p)}" y2="${y(p)}"/><text x="${x0 - 6}" y="${y(p) + 3}" text-anchor="end">${p}%</text>`;
  for (let d = 6; d >= 0; d--) {
    const t = new Date(to - d * 86_400_000).setHours(0, 0, 0, 0);
    if (t > from) svg += `<line class="grid v" x1="${x(t)}" x2="${x(t)}" y1="${top}" y2="${bottom}"/><text x="${x(t)}" y="${h - 4}" text-anchor="middle">${esc(new Date(t).toLocaleDateString([], { weekday: 'short' }))}</text>`;
  }
  const line = pts.map(([t, v]) => `${x(t).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  svg += `<polygon fill="var(--disk)" opacity=".12" points="${x(pts[0][0]).toFixed(1)},${bottom} ${line} ${x(pts.at(-1)[0]).toFixed(1)},${bottom}"/>`;
  svg += `<polyline fill="none" stroke="var(--disk)" stroke-width="1.5" points="${line}"/>`;
  el.innerHTML = `${svg}</svg>`;
  const first = pts[0][1], last = pts.at(-1)[1];
  meta.textContent = `${last.toFixed(0)}% now · ${last >= first ? '+' : ''}${(last - first).toFixed(1)} pts this week`;
}

async function poll() {
  try {
    const res = await fetch('/api/forecasts', { cache: 'no-store' });
    if (res.ok) render(await res.json());
  } catch {
    // keep whatever is shown
  }
  try {
    const res = await fetch('/api/history?metric=disk&range=7d', { cache: 'no-store' });
    if (res.ok) { trend = await res.json(); drawTrend(); }
  } catch {
    // keep whatever is shown
  }
}

const trendEl = document.getElementById('disk-trend');
if (trendEl) new ResizeObserver(() => requestAnimationFrame(drawTrend)).observe(trendEl);

poll();
setInterval(poll, 60_000);
