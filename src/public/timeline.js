// Agent timeline card: per-thread run lanes with CPU/RAM and concurrency overlays.
const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const W = 800, LANE = 14, GAP = 4, LEFT = 4, RIGHT = 4, TOP = 4, CHART = 56;
const LABEL = { running: 'Running', waiting: 'Waiting on you', finished: 'Finished', failed: 'Failed', cancelled: 'Cancelled' };
let range = '24h';
let data = null;
let timer = null;

function dur(ms) {
  const m = Math.round(ms / 60000);
  if (m < 1) return `${Math.max(1, Math.round(ms / 1000))}s`;
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

function render() {
  const body = $('tl-body');
  if (!data) return;
  const { from, to, lanes, load, concurrency, stats } = data;
  $('tl-stats').innerHTML = lanes.length
    ? `<span>Peak concurrency <b>${stats.peakConcurrency}</b></span><span>Waiting on you <b>${dur(stats.waitingMs)}</b></span><span>Longest wait <b>${dur(stats.longestWaitMs)}</b></span><span>${stats.runs} runs${data.laneCount > lanes.length ? ` · showing latest ${lanes.length} of ${data.laneCount} threads` : ''}</span>`
    : '';
  if (!lanes.length && !load.length) {
    body.innerHTML = '<p class="muted">No agent runs in this period.</p>';
    return;
  }
  const x = (t) => LEFT + ((t - from) / (to - from)) * (W - LEFT - RIGHT);
  const lanesH = lanes.length * (LANE + GAP);
  const chartTop = TOP + lanesH + 16;
  const H = chartTop + CHART + 14;
  const y = (pct) => chartTop + CHART - (Math.min(100, pct) / 100) * CHART;
  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Agent run timeline">`;
  lanes.forEach((l, i) => {
    const top = TOP + i * (LANE + GAP);
    l.intervals.forEach((iv, j) => {
      const inset = iv.state === 'waiting' ? 3 : 0;
      svg += `<rect class="tl-run ${iv.state}" data-l="${i}" data-i="${j}" x="${x(iv.start).toFixed(1)}" y="${top + inset}" width="${Math.max(2, x(iv.end) - x(iv.start)).toFixed(1)}" height="${LANE - inset * 2}" rx="2"/>`;
    });
  });
  const path = (idx, color) => load.length
    ? `<polyline class="tl-line" stroke="${color}" points="${load.map((s) => `${x(s[0]).toFixed(1)},${y(s[idx]).toFixed(1)}`).join(' ')}"/>`
    : '';
  svg += `<line x1="${LEFT}" x2="${W - RIGHT}" y1="${chartTop + CHART}" y2="${chartTop + CHART}" stroke="var(--line)"/>`;
  svg += path(1, 'var(--cpu)') + path(2, 'var(--mem)');
  const maxC = Math.max(1, stats.peakConcurrency);
  if (concurrency.length) {
    let d = '';
    let prev = 0;
    for (const [t, n] of concurrency) {
      d += `${d ? 'L' : 'M'}${x(t).toFixed(1)},${chartTop + CHART - (prev / maxC) * CHART} L${x(t).toFixed(1)},${chartTop + CHART - (n / maxC) * CHART} `;
      prev = n;
    }
    svg += `<path class="tl-line" stroke="var(--gpu)" stroke-dasharray="3 2" d="${d}L${x(to).toFixed(1)},${chartTop + CHART - (prev / maxC) * CHART}"/>`;
  }
  svg += `<text x="${LEFT}" y="${H - 2}">${new Date(from).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</text>`;
  svg += `<text x="${W - RIGHT}" y="${H - 2}" text-anchor="end">now</text>`;
  svg += `<text x="${LEFT}" y="${chartTop - 4}">CPU (blue) · RAM (green) % · agents (dashed purple, max ${maxC})</text></svg>`;
  body.innerHTML = svg;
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

async function refresh() {
  if (document.hidden) return;
  try {
    const res = await fetch(`/api/timeline?range=${range}`);
    data = await res.json();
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
refresh();
timer = setInterval(refresh, 60_000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
