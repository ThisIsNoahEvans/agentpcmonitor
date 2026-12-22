// Interactive History drawer: click CPU / Memory / GPU / Disk cards or sensors to explore 1h–30d trends.
import { fmtChartValue, renderInteractiveChart } from './charts.js';
import { fmtClock } from './fmt.js';
import { getPrefs, subscribePrefs } from './prefs.js';

const GROUPS = {
  'm-cpu': {
    title: 'CPU',
    color: 'var(--cpu)',
    metrics: [
      ['cpu', 'Usage', '%'],
      ['cpuTemp', 'Temp', '°C'],
    ],
  },
  'm-mem': {
    title: 'Memory',
    color: 'var(--mem)',
    metrics: [
      ['mem', 'RAM', '%'],
      ['swap', 'Swap', '%'],
    ],
  },
  'm-gpu': {
    title: 'GPU',
    color: 'var(--gpu)',
    metrics: [
      ['gpu', 'Utilization', '%'],
      ['gpuMem', 'VRAM', '%'],
      ['gpuTemp', 'Temp', '°C'],
    ],
  },
  'm-disk': {
    title: 'Disk and I/O',
    color: 'var(--disk)',
    metrics: [
      ['disk', 'Used', '%'],
      ['rx', 'Download', 'B/s'],
      ['tx', 'Upload', 'B/s'],
      ['diskRead', 'Disk read', 'B/s'],
      ['diskWrite', 'Disk write', 'B/s'],
    ],
  },
};

const RANGES = ['1h', '24h', '7d', '30d'];
const RANGE_MS = { '1h': 3_600_000, '24h': 86_400_000, '7d': 7 * 86_400_000, '30d': 30 * 86_400_000 };

const dlg = document.getElementById('history-sheet');
let group = null;
let metricIdx = 0;
let range = '24h';
let reqId = 0;
let lastData = null;

function fmtTime(t) {
  const d = new Date(t);
  return range === '1h' || range === '24h'
    ? fmtClock(t)
    : d.toLocaleDateString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function draw(data) {
  if (!dlg || !group) return;
  const [, label, unit] = group.metrics[metricIdx];
  const chartEl = document.getElementById('history-chart');
  const statsEl = document.getElementById('history-stats');
  const pts = data?.points || [];
  if (pts.length < 2) {
    chartEl.innerHTML = '<div class="empty">Not enough history yet</div>';
    statsEl.innerHTML = '';
    return;
  }

  const tempUnit = getPrefs().tempUnit;
  const vs = pts.map((p) => p[1]);
  const maxVal = Math.max(...vs);
  const minVal = Math.min(...vs);
  const avgVal = vs.reduce((a, b) => a + b, 0) / vs.length;
  const peakIdx = vs.indexOf(maxVal);
  const nowVal = vs[vs.length - 1];

  const leftMax = unit === '%'
    ? Math.max(100, maxVal)
    : unit === '°C'
      ? Math.max(90, Math.ceil((maxVal + 10) / 10) * 10)
      : Math.max(1, maxVal * 1.15);

  const to = Date.now();
  const from = Math.min(pts[0][0], to - (RANGE_MS[range] || RANGE_MS['24h']));

  renderInteractiveChart(chartEl, {
    from,
    to,
    leftMax,
    leftUnit: unit,
    leftPad: unit === 'B/s' ? 54 : 38,
    tempUnit,
    ariaLabel: `${group.title} ${label} over ${range}`,
    series: [{
      id: 'metric',
      label,
      color: group.color,
      unit,
      area: true,
      points: pts,
    }],
  });

  statsEl.innerHTML = [
    ['Now', fmtChartValue(nowVal, unit, tempUnit), ''],
    ['Average', fmtChartValue(avgVal, unit, tempUnit), ''],
    ['Peak', fmtChartValue(maxVal, unit, tempUnit), fmtTime(pts[peakIdx][0])],
    ['Lowest', fmtChartValue(minVal, unit, tempUnit), ''],
  ].map(([k, v, sub]) => `<div class="hist-stat"><span>${k}</span><b class="num">${v}</b>${sub ? `<small class="faint">${sub}</small>` : ''}</div>`).join('');
}

async function load() {
  if (!group) return;
  const [metric] = group.metrics[metricIdx];
  const id = ++reqId;
  try {
    const res = await fetch(`/api/history?metric=${metric}&range=${range}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(String(res.status));
    const data = await res.json();
    if (id === reqId) {
      lastData = data;
      draw(data);
    }
  } catch {
    if (id === reqId) {
      document.getElementById('history-chart').innerHTML = '<div class="empty">History unavailable</div>';
      document.getElementById('history-stats').innerHTML = '';
    }
  }
}

function renderControls() {
  if (!dlg || !group) return;
  document.getElementById('history-title').textContent = `${group.title} history`;
  dlg.querySelector('[data-metrics]').innerHTML = group.metrics
    .map((m, i) => `<button type="button" data-m="${i}" aria-pressed="${i === metricIdx}" class="${i === metricIdx ? 'active' : ''}">${m[1]}</button>`)
    .join('');
  dlg.querySelector('[data-ranges]').innerHTML = RANGES
    .map((r, i) => `<button type="button" data-r="${i}" aria-pressed="${r === range}" class="${r === range ? 'active' : ''}">${r}</button>`)
    .join('');
}

export function openHistory(groupKey, metricName = null) {
  if (!dlg || !GROUPS[groupKey]) return;
  group = GROUPS[groupKey];
  metricIdx = metricName ? Math.max(0, group.metrics.findIndex((m) => m[0] === metricName)) : 0;
  renderControls();
  if (!dlg.open) dlg.showModal();
  requestAnimationFrame(load);
}

if (dlg) {
  dlg.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (e.target === dlg || btn?.hasAttribute('data-close')) return dlg.close();
    if (btn?.dataset.m !== undefined) {
      metricIdx = Number(btn.dataset.m);
      renderControls();
      load();
    } else if (btn?.dataset.r !== undefined) {
      range = RANGES[Number(btn.dataset.r)];
      renderControls();
      load();
    }
  });
}

document.addEventListener('click', (e) => {
  const card = e.target.closest?.('.hero .metric');
  if (card && GROUPS[card.id] && !e.target.closest('button, a')) {
    openHistory(card.id);
    return;
  }
  const histTrigger = e.target.closest?.('[data-history]');
  if (histTrigger) {
    openHistory(histTrigger.dataset.history, histTrigger.dataset.metric || null);
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const card = e.target.closest?.('.hero .metric');
  if (card && GROUPS[card.id]) {
    e.preventDefault();
    openHistory(card.id);
  }
});

subscribePrefs(() => {
  if (dlg?.open && lastData) draw(lastData);
});
