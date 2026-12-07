// History detail view: click a CPU / Memory / GPU / Disk card to see its trend over 1h–30d.
const GROUPS = {
  'm-cpu': { title: 'CPU', metrics: [['cpu', 'Usage', '%'], ['cpuTemp', 'Temp', '°C']], color: '#4cc9f0' },
  'm-mem': { title: 'Memory', metrics: [['mem', 'RAM', '%'], ['swap', 'Swap', '%']], color: '#3ddc97' },
  'm-gpu': { title: 'GPU', metrics: [['gpu', 'Util', '%'], ['gpuMem', 'VRAM', '%'], ['gpuTemp', 'Temp', '°C']], color: '#a78bfa' },
  'm-disk': { title: 'Disk & I/O', metrics: [['disk', 'Root used', '%'], ['rx', 'Net ↓', 'B/s'], ['tx', 'Net ↑', 'B/s'], ['diskRead', 'Disk R', 'B/s'], ['diskWrite', 'Disk W', 'B/s']], color: '#f59e0b' },
};
const RANGES = ['1h', '24h', '7d', '30d'];

const style = document.createElement('style');
style.textContent = `
.metric { cursor: pointer; }
#history-sheet .seg { margin: 8px 0; flex-wrap: wrap; }
#history-sheet svg { width: 100%; height: 180px; display: block; background: rgba(255,255,255,.03); border-radius: 8px; }
#history-sheet .hist-stats { display: flex; gap: 16px; flex-wrap: wrap; color: var(--muted); font-size: .9rem; margin-top: 8px; }
#history-sheet .hist-stats b { color: var(--text); }`;
document.head.appendChild(style);

let dlg = null;
let group = null;
let metricIdx = 0;
let range = '1h';
let reqId = 0;

function fmt(v, unit) {
  if (unit === 'B/s') {
    const u = ['B', 'KB', 'MB', 'GB'];
    let i = 0;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${u[i]}/s`;
  }
  return `${v.toFixed(unit === '%' ? 1 : 0)}${unit}`;
}

function fmtTime(t) {
  const d = new Date(t);
  return range === '1h' || range === '24h'
    ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function draw(data, unit) {
  const svg = dlg.querySelector('svg');
  const stats = dlg.querySelector('.hist-stats');
  const pts = data.points;
  if (pts.length < 2) {
    svg.innerHTML = '';
    stats.textContent = 'Not enough history yet.';
    return;
  }
  const w = 600, h = 180, pad = 4;
  const t0 = pts[0][0], t1 = pts[pts.length - 1][0];
  const vs = pts.map((p) => p[1]);
  const max = unit === '%' ? Math.max(100, ...vs) : Math.max(...vs) * 1.1 || 1;
  const x = (t) => ((t - t0) / (t1 - t0 || 1)) * w;
  const y = (v) => h - pad - (v / max) * (h - pad * 2);
  const line = pts.map(([t, v]) => `${x(t).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const c = group.color;
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.innerHTML = `<polygon points="0,${h} ${line} ${w},${h}" fill="${c}" fill-opacity=".18"/>
    <polyline points="${line}" fill="none" stroke="${c}" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round"/>`;
  const avg = vs.reduce((a, b) => a + b, 0) / vs.length;
  const peakAt = pts[vs.indexOf(Math.max(...vs))][0];
  stats.innerHTML = `<span>now <b>${fmt(vs[vs.length - 1], unit)}</b></span><span>avg <b>${fmt(avg, unit)}</b></span>
    <span>peak <b>${fmt(Math.max(...vs), unit)}</b> at ${fmtTime(peakAt)}</span><span>${fmtTime(t0)} → ${fmtTime(t1)}</span>`;
}

async function load() {
  const [metric, , unit] = group.metrics[metricIdx];
  const id = ++reqId;
  try {
    const res = await fetch(`/api/history?metric=${metric}&range=${range}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(String(res.status));
    const data = await res.json();
    if (id === reqId) draw(data, unit);
  } catch {
    if (id === reqId) dlg.querySelector('.hist-stats').textContent = 'History unavailable.';
  }
}

function buttons(items, active, attr) {
  return items.map((label, i) => `<button ${attr}="${i}" class="${i === active ? 'active' : ''}">${label}</button>`).join('');
}

function render() {
  dlg.querySelector('h2').textContent = `${group.title} history`;
  dlg.querySelector('[data-metrics]').innerHTML = buttons(group.metrics.map((m) => m[1]), metricIdx, 'data-m');
  dlg.querySelector('[data-ranges]').innerHTML = buttons(RANGES, RANGES.indexOf(range), 'data-r');
  load();
}

function ensureDialog() {
  if (dlg) return;
  dlg = document.createElement('dialog');
  dlg.id = 'history-sheet';
  dlg.className = 'sheet';
  dlg.innerHTML = `<div class="sheet-head"><h2></h2><button class="btn ghost" data-close>Done</button></div>
    <div class="sheet-body"><div class="seg" data-metrics></div><div class="seg" data-ranges></div><svg></svg><div class="hist-stats"></div></div>`;
  dlg.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (e.target === dlg || b?.hasAttribute('data-close')) return dlg.close();
    if (b?.dataset.m !== undefined) metricIdx = Number(b.dataset.m);
    else if (b?.dataset.r !== undefined) range = RANGES[Number(b.dataset.r)];
    else return;
    render();
  });
  document.body.appendChild(dlg);
}

document.addEventListener('click', (e) => {
  const card = e.target.closest?.('.hero .metric');
  if (!card || !GROUPS[card.id] || e.target.closest('button, a')) return;
  ensureDialog();
  group = GROUPS[card.id];
  metricIdx = 0;
  render();
  if (!dlg.open) dlg.showModal();
});
