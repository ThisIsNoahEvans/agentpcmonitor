// Forecasts store (for inline disk & AI limit ETA pills) + interactive Storage root-disk trend chart.
import { renderInteractiveChart } from './charts.js';
import { getActiveTab } from './tabs.js';

let latestForecasts = { disks: [], limits: [] };
let diskTrend = null;
let diskRange = '7d';

const RANGE_MS = { '24h': 86_400_000, '7d': 7 * 86_400_000, '30d': 30 * 86_400_000 };

export function getForecasts() {
  return latestForecasts;
}

export function drawDiskTrend() {
  const el = document.getElementById('disk-trend');
  const meta = document.getElementById('disk-trend-meta');
  if (!el || !el.offsetParent) return;
  const pts = diskTrend?.points || [];
  if (pts.length < 2) {
    if (meta) meta.textContent = '';
    el.innerHTML = '<div class="empty">Waiting for samples</div>';
    return;
  }
  const to = Date.now();
  const from = to - (RANGE_MS[diskRange] || RANGE_MS['7d']);
  renderInteractiveChart(el, {
    from,
    to,
    leftMax: 100,
    leftUnit: '%',
    ariaLabel: `Root disk usage over ${diskRange}`,
    series: [{
      id: 'disk',
      label: 'Root /',
      color: 'var(--disk)',
      unit: '%',
      area: true,
      points: pts,
    }],
  });
  const first = pts[0][1];
  const last = pts[pts.length - 1][1];
  const diff = last - first;
  if (meta) {
    meta.textContent = `${last.toFixed(0)}% · ${diff >= 0 ? '+' : ''}${diff.toFixed(1)} pts`;
  }
}

async function fetchDiskTrend() {
  try {
    const res = await fetch(`/api/history?metric=disk&range=${diskRange}`, { cache: 'no-store' });
    if (res.ok) {
      diskTrend = await res.json();
      drawDiskTrend();
    }
  } catch {}
}

async function poll() {
  if (document.hidden) return;
  try {
    const res = await fetch('/api/forecasts', { cache: 'no-store' });
    if (res.ok) {
      latestForecasts = await res.json();
      window.dispatchEvent(new CustomEvent('apm:forecasts', { detail: latestForecasts }));
    }
  } catch {}
  if (getActiveTab() === 'storage' || !diskTrend) {
    await fetchDiskTrend();
  }
}

document.getElementById('disk-trend-range')?.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-range]');
  if (!btn || btn.dataset.range === diskRange) return;
  diskRange = btn.dataset.range;
  for (const b of document.querySelectorAll('#disk-trend-range button')) {
    b.classList.toggle('active', b === btn);
  }
  fetchDiskTrend();
});

const trendEl = document.getElementById('disk-trend');
if (trendEl) {
  let raf = 0;
  new ResizeObserver(() => {
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(drawDiskTrend);
  }).observe(trendEl);
}

window.addEventListener('apm:tab', (e) => {
  if (e.detail?.tab === 'storage') {
    if (!diskTrend) fetchDiskTrend();
    else requestAnimationFrame(drawDiskTrend);
  }
});

poll();
setInterval(poll, 60_000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
