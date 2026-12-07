// Agent timeline: KPI tiles, per-thread run lanes (scrolling) and a pinned CPU/RAM/concurrency
// chart. The same load chart also draws the Overview's "Last 24 hours" card.
const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const LANE = 12, GAP = 5, LABEL_W = 180, PAD = 8, AXIS = 18;
const LABEL = { running: 'Running', waiting: 'Waiting on you', finished: 'Finished', failed: 'Failed', cancelled: 'Cancelled' };
let range = '24h';
let data = null; // current range, for the Agents tab
let day = null; // always 24h, for the Overview chart

function dur(ms) {
  const m = Math.round(ms / 60000);
  if (m < 1) return `${Math.max(1, Math.round(ms / 1000))}s`;
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

// Local-time tick marks: every 3 hours for a day, every day for a week.
function ticks(from, to) {
  const span = to - from;
  const step = span > 2 * 86_400_000 ? 86_400_000 : span > 6 * 3_600_000 ? 3 * 3_600_000 : 3_600_000;
  const d = new Date(from);
  if (step >= 86_400_000) d.setHours(24, 0, 0, 0);
  else d.setMinutes(0, 0, 0), d.setHours(Math.ceil((d.getHours() + 0.01) / (step / 3_600_000)) * (step / 3_600_000));
  const out = [];
  for (let t = d.getTime(); t < to; t += step) {
    const dt = new Date(t);
    out.push([t, step >= 86_400_000 ? dt.toLocaleDateString([], { weekday: 'short', day: 'numeric' }) : dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })]);
  }
  return out;
}

const scaleX = (from, to, x0, x1) => (t) => x0 + ((t - from) / (to - from)) * (x1 - x0);

// CPU/RAM % lines plus agent concurrency (shaded, its own scale) over [from, to].
function loadChart(el, d, { label = true } = {}) {
  const w = Math.max(200, el.clientWidth), h = Math.max(80, el.clientHeight);
  const { from, to, load = [], concurrency = [], stats = {} } = d;
  const x0 = label ? LABEL_W : 34, x1 = w - 30, top = 6, bottom = h - AXIS;
  const x = scaleX(from, to, x0, x1);
  const y = (pct) => bottom - (Math.min(100, Math.max(0, pct)) / 100) * (bottom - top);
  let svg = `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="CPU, RAM and agent concurrency">`;
  for (const p of [0, 50, 100]) {
    svg += `<line class="grid" x1="${x0}" x2="${x1}" y1="${y(p)}" y2="${y(p)}"/><text x="${x0 - 6}" y="${y(p) + 3}" text-anchor="end">${p}%</text>`;
  }
  for (const [t, l] of ticks(from, to)) svg += `<line class="grid v" x1="${x(t)}" x2="${x(t)}" y1="${top}" y2="${bottom}"/><text x="${x(t)}" y="${h - 4}" text-anchor="middle">${l}</text>`;
  if (label) svg += `<text class="lbl" x="${PAD}" y="${top + 10}">Load</text><text x="${PAD}" y="${top + 24}">CPU · RAM · agents</text>`;
  // Agents first, as a soft stepped area on its own scale (right axis), so the CPU/RAM lines sit on top.
  if (concurrency.length) {
    const maxC = Math.max(1, stats.peakConcurrency || 0, ...concurrency.map((c) => c[1]));
    const cy = (n) => (bottom - (n / maxC) * (bottom - top)).toFixed(1);
    let p = `M${x(concurrency[0][0]).toFixed(1)},${bottom}`, prev = 0;
    for (const [t, n] of concurrency) {
      const xt = x(t).toFixed(1);
      p += ` L${xt},${cy(prev)} L${xt},${cy(n)}`;
      prev = n;
    }
    svg += `<path class="conc" d="${p} L${x1},${cy(prev)} L${x1},${bottom} Z"/>`;
    svg += `<text x="${x1 + 4}" y="${top + 8}" fill="var(--gpu)">${maxC}</text><text x="${x1 + 4}" y="${bottom}" fill="var(--gpu)">0</text>`;
  }
  if (load.length) {
    const pts = (i) => load.map((s) => `${x(s[0]).toFixed(1)},${y(s[i]).toFixed(1)}`).join(' ');
    svg += `<polygon class="area" points="${x(load[0][0]).toFixed(1)},${bottom} ${pts(1)} ${x(load.at(-1)[0]).toFixed(1)},${bottom}"/>`;
    svg += `<polyline class="tl-line" stroke="var(--mem)" points="${pts(2)}"/><polyline class="tl-line" stroke="var(--cpu)" points="${pts(1)}"/>`;
  }
  el.innerHTML = `${svg}</svg>`;
}

function kpis(d) {
  const { stats, lanes } = d;
  const tile = (k, v, sub = '') => `<div class="kpi"><span>${k}</span><b class="num">${v}</b>${sub ? `<small>${sub}</small>` : ''}</div>`;
  const running = lanes.filter((l) => l.intervals.some((iv) => (iv.state === 'running' || iv.state === 'waiting') && iv.end >= d.to - 120_000)).length;
  $('tl-stats').innerHTML = [
    tile('Active now', running),
    tile('Peak concurrency', stats.peakConcurrency),
    tile('Runs', stats.runs, `${d.laneCount ?? lanes.length} threads`),
    tile('Waiting on you', dur(stats.waitingMs)),
    tile('Longest wait', dur(stats.longestWaitMs)),
  ].join('');
}

function lanesSvg(d) {
  const body = $('tl-body');
  const w = Math.max(400, body.clientWidth);
  const { from, to, lanes } = d;
  const x = scaleX(from, to, LABEL_W, w - 30);
  const H = PAD + lanes.length * (LANE + GAP);
  let svg = `<svg width="${w}" height="${H}" viewBox="0 0 ${w} ${H}" role="img" aria-label="Agent run timeline">`;
  for (const [t] of ticks(from, to)) svg += `<line class="grid v" x1="${x(t)}" x2="${x(t)}" y1="0" y2="${H}"/>`;
  lanes.forEach((l, i) => {
    const top = PAD / 2 + i * (LANE + GAP);
    const name = `${l.project || 'No project'} · ${l.title || ''}`;
    svg += `<text class="lane" x="${PAD}" y="${top + LANE - 2}"><title>${esc(name)}</title>${esc(name.length > 30 ? `${name.slice(0, 29)}…` : name)}</text>`;
    l.intervals.forEach((iv, j) => {
      const inset = iv.state === 'waiting' ? 3 : 0;
      svg += `<rect class="tl-run ${iv.state}" data-l="${i}" data-i="${j}" x="${x(iv.start).toFixed(1)}" y="${top + inset}" width="${Math.max(2, x(iv.end) - x(iv.start)).toFixed(1)}" height="${LANE - inset * 2}" rx="2"/>`;
    });
  });
  body.innerHTML = `${svg}</svg>`;
}

function render() {
  if (data && $('tl-body').offsetParent) {
    kpis(data);
    if (!data.lanes.length) $('tl-body').innerHTML = '<p class="muted">No agent runs in this period.</p>';
    else lanesSvg(data);
    loadChart($('tl-load'), data);
  }
  const ov = $('ov-activity');
  if (day && ov?.offsetParent) loadChart(ov, day, { label: false });
}

function tip(e) {
  const t = $('tl-tip');
  const r = e.target.closest?.('.tl-run');
  if (!r || !data) return t.classList.add('hidden');
  const lane = data.lanes[r.dataset.l];
  const iv = lane.intervals[r.dataset.i];
  t.innerHTML = `<b>${esc(lane.title)}</b><br>${esc(lane.project || 'No project')}<br>${LABEL[iv.state]} · ${dur(iv.end - iv.start)}<br>${new Date(iv.start).toLocaleString()}`;
  t.classList.remove('hidden');
  const host = $('timeline').getBoundingClientRect();
  t.style.left = `${Math.max(4, Math.min(e.clientX - host.left + 12, host.width - 270))}px`;
  t.style.top = `${e.clientY - host.top + 14}px`;
}

async function get(r) {
  const res = await fetch(`/api/timeline?range=${r}`);
  if (!res.ok) throw new Error(String(res.status));
  return res.json();
}

async function refresh() {
  if (document.hidden) return;
  try {
    data = await get(range);
    day = range === '24h' ? data : await get('24h');
    render();
  } catch {
    $('tl-body').innerHTML = '<p class="muted">Timeline unavailable.</p>';
  }
}

document.querySelectorAll('.tl-range').forEach((b) => b.addEventListener('click', () => {
  range = b.dataset.range;
  document.querySelectorAll('.tl-range').forEach((o) => o.classList.toggle('active', o === b));
  refresh();
}));
$('tl-body').addEventListener('pointermove', tip);
$('tl-body').addEventListener('pointerleave', () => $('tl-tip').classList.add('hidden'));
$('tl-body').addEventListener('click', tip);

// Charts are drawn at their real pixel size, so redraw when a card resizes or a tab is shown.
let raf = 0;
const redraw = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(render); };
const ro = new ResizeObserver(redraw);
for (const id of ['tl-body', 'tl-load', 'ov-activity']) if ($(id)) ro.observe($(id));

refresh();
setInterval(refresh, 60_000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
