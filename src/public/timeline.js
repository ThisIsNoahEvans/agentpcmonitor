// Interactive Agent Timeline (searchable, filterable, synchronized load crosshair)
// + Overview's interactive Activity chart (range switcher & clickable series toggles).
import { renderInteractiveChart, timeTicks } from './charts.js';
import { esc, fmtDateTime, fmtDur } from './fmt.js';
import { getPrefs, setOverviewSeries, setPref, subscribePrefs } from './prefs.js';
import { getActiveTab } from './tabs.js';

const $ = (id) => document.getElementById(id);

const LANE = 13;
const GAP = 6;
const LABEL_W = 190;
const PAD = 8;
const STATE_LABEL = {
  running: 'Running',
  waiting: 'Waiting',
  finished: 'Finished',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

let agentsRange = '24h';
let stateFilter = 'all'; // 'all' | 'running' | 'waiting' | 'failed'
let searchQuery = '';

const cache = { '24h': null, '7d': null };

function scaleX(from, to, x0, x1) {
  const span = Math.max(1, to - from);
  return (t) => x0 + ((t - from) / span) * (x1 - x0);
}

function buildLoadSeries(d, enabled = { cpu: true, mem: true, agents: true }) {
  const out = [];
  const load = d.load || [];
  const conc = d.concurrency || [];
  if (enabled.agents && conc.length) {
    out.push({
      id: 'agents',
      label: 'Agents',
      color: 'var(--gpu)',
      unit: '',
      axis: 'right',
      step: true,
      max: Math.max(1, d.stats?.peakConcurrency || 0),
      points: conc,
    });
  }
  if (enabled.mem && load.length) {
    out.push({
      id: 'mem',
      label: 'RAM',
      color: 'var(--mem)',
      unit: '%',
      points: load.map((s) => [s[0], s[2]]),
    });
  }
  if (enabled.cpu && load.length) {
    out.push({
      id: 'cpu',
      label: 'CPU',
      color: 'var(--cpu)',
      unit: '%',
      area: true,
      points: load.map((s) => [s[0], s[1]]),
    });
  }
  return out;
}

function renderOverviewActivity() {
  const el = $('ov-activity');
  if (!el || !el.offsetParent) return;
  const prefs = getPrefs();
  const d = cache[prefs.overviewRange];
  if (!d) return;
  const series = buildLoadSeries(d, prefs.overviewSeries);
  if (!series.length) {
    el.innerHTML = '<div class="empty">Enable a series above</div>';
    return;
  }
  renderInteractiveChart(el, {
    from: d.from,
    to: d.to,
    leftMax: 100,
    leftUnit: '%',
    leftPad: 36,
    rightPad: 26,
    ariaLabel: `CPU, RAM and agent concurrency (${prefs.overviewRange})`,
    series,
  });
}

function syncOverviewControls() {
  const prefs = getPrefs();
  for (const b of document.querySelectorAll('#ov-series-toggles button[data-series]')) {
    b.classList.toggle('active', Boolean(prefs.overviewSeries[b.dataset.series]));
  }
  for (const b of document.querySelectorAll('#ov-act-range button[data-range]')) {
    b.classList.toggle('active', b.dataset.range === prefs.overviewRange);
  }
}

function renderKpis(d) {
  const host = $('tl-stats');
  if (!host) return;
  const { stats, lanes } = d;
  const activeNow = lanes.filter((l) => l.intervals.some((iv) => (iv.state === 'running' || iv.state === 'waiting') && iv.end >= d.to - 120_000)).length;
  const failedCount = lanes.filter((l) => l.intervals.some((iv) => iv.state === 'failed')).length;

  const tile = (label, val, sub, filterState = '') => {
    const isActive = Boolean(filterState && filterState !== 'all' && stateFilter === filterState);
    const cls = `kpi${filterState ? ' clickable' : ''}${isActive ? ' active' : ''}`;
    return `<button type="button" class="${cls}" ${filterState ? `data-kpi-filter="${filterState}"` : 'disabled'}>
      <span>${label}</span><b class="num">${val}</b>${sub ? `<small>${sub}</small>` : ''}
    </button>`;
  };

  host.innerHTML = [
    tile('Active', activeNow, 'now', 'running'),
    tile('Peak parallel', stats.peakConcurrency, agentsRange),
    tile('Runs', stats.runs, `${d.laneCount ?? lanes.length} threads`, 'all'),
    tile('Waiting', fmtDur(stats.waitingMs), `max ${fmtDur(stats.longestWaitMs)}`, 'waiting'),
    tile('Failed threads', failedCount, agentsRange, 'failed'),
  ].join('');
}

let laneXFn = null;

function filteredLanes(d) {
  const q = searchQuery.trim().toLowerCase();
  return d.lanes.filter((l) => {
    if (stateFilter !== 'all' && !l.intervals.some((iv) => iv.state === stateFilter)) return false;
    if (q && !`${l.project} ${l.title}`.toLowerCase().includes(q)) return false;
    return true;
  });
}

function renderLanes(d) {
  const body = $('tl-body');
  if (!body) return;
  const lanes = filteredLanes(d);
  if (!lanes.length) {
    laneXFn = null;
    body.innerHTML = `<div class="empty">${d.lanes.length ? 'No matching runs' : 'No agent runs in this window'}</div>`;
    return;
  }

  const w = Math.max(420, body.clientWidth);
  const { from, to } = d;
  const x1 = w - 28;
  const x = scaleX(from, to, LABEL_W, x1);
  laneXFn = x;
  const H = PAD + lanes.length * (LANE + GAP) + 4;

  let svg = `<svg width="${w}" height="${H}" viewBox="0 0 ${w} ${H}" role="img" aria-label="Agent run timeline">`;
  for (const [t] of timeTicks(from, to, Math.max(4, Math.floor((x1 - LABEL_W) / 95)))) {
    const xx = x(t).toFixed(1);
    svg += `<line class="grid v" x1="${xx}" x2="${xx}" y1="0" y2="${H}"/>`;
  }

  lanes.forEach((l, i) => {
    const top = PAD / 2 + i * (LANE + GAP);
    const label = l.project ? `${l.project} · ${l.title}` : l.title;
    const clipped = label.length > 29 ? `${label.slice(0, 28)}…` : label;
    svg += `<text class="lane" x="${PAD}" y="${top + LANE - 2}"><title>${esc(label)}</title>${esc(clipped)}</text>`;
    l.intervals.forEach((iv, j) => {
      const inset = iv.state === 'waiting' ? 3 : 0;
      const sx = x(iv.start);
      const sw = Math.max(3, x(iv.end) - sx);
      svg += `<rect class="tl-run ${iv.state}" data-lane="${esc(l.id)}" data-idx="${j}" x="${sx.toFixed(1)}" y="${top + inset}" width="${sw.toFixed(1)}" height="${LANE - inset * 2}" rx="2.5"/>`;
    });
  });

  svg += `<line data-tl-xhair class="chart-xhair" x1="${LABEL_W}" x2="${LABEL_W}" y1="0" y2="${H}" visibility="hidden"/>`;
  svg += '</svg>';
  body.innerHTML = svg;
}

function syncLaneCrosshair(ts) {
  const xhair = $('tl-body')?.querySelector('[data-tl-xhair]');
  if (!xhair || !laneXFn) return;
  if (ts == null) {
    xhair.setAttribute('visibility', 'hidden');
    return;
  }
  const xx = laneXFn(ts).toFixed(1);
  xhair.setAttribute('x1', xx);
  xhair.setAttribute('x2', xx);
  xhair.setAttribute('visibility', 'visible');
}

function renderAgentsTab() {
  const d = cache[agentsRange];
  if (!d || !$('tl-body')?.offsetParent) return;
  renderKpis(d);
  renderLanes(d);
  renderInteractiveChart($('tl-load'), {
    from: d.from,
    to: d.to,
    leftMax: 100,
    leftUnit: '%',
    leftPad: LABEL_W,
    rightPad: 28,
    leftLabel: 'Load',
    ariaLabel: 'CPU, RAM and agent concurrency',
    series: buildLoadSeries(d),
    onHoverTime: syncLaneCrosshair,
  });
}

function renderAll() {
  syncOverviewControls();
  if (getActiveTab() === 'overview') renderOverviewActivity();
  if (getActiveTab() === 'agents') renderAgentsTab();
}

function showLaneTip(e) {
  const tip = $('tl-tip');
  const rect = e.target.closest?.('.tl-run');
  const d = cache[agentsRange];
  if (!rect || !d) return tip?.classList.add('hidden');
  const lane = d.lanes.find((l) => l.id === rect.dataset.lane);
  const iv = lane?.intervals[Number(rect.dataset.idx)];
  if (!lane || !iv) return tip?.classList.add('hidden');
  tip.innerHTML = `<div class="ct-time">${esc(STATE_LABEL[iv.state] || iv.state)} · ${fmtDur(iv.end - iv.start)}</div>
    <div style="font-weight:600;margin-bottom:2px">${esc(lane.title)}</div>
    ${lane.project ? `<div class="muted small">${esc(lane.project)}</div>` : ''}
    <div class="faint small mono" style="margin-top:3px">${esc(fmtDateTime(iv.start))}</div>`;
  tip.classList.remove('hidden');
  const host = $('timeline').getBoundingClientRect();
  tip.style.left = `${Math.max(6, Math.min(e.clientX - host.left + 12, host.width - 260))}px`;
  tip.style.top = `${Math.max(6, e.clientY - host.top + 14)}px`;
}

async function fetchRange(r) {
  const res = await fetch(`/api/timeline?range=${r}`);
  if (!res.ok) throw new Error(String(res.status));
  cache[r] = await res.json();
  return cache[r];
}

async function refresh() {
  if (document.hidden) return;
  const needed = new Set([agentsRange, getPrefs().overviewRange]);
  try {
    await Promise.all([...needed].map(fetchRange));
    renderAll();
  } catch {
    if ($('tl-body') && !cache[agentsRange]) $('tl-body').innerHTML = '<div class="empty">Timeline unavailable</div>';
  }
}

function setStateFilter(next) {
  stateFilter = next;
  for (const b of document.querySelectorAll('#tl-state-filter button')) {
    b.classList.toggle('active', b.dataset.state === next);
  }
  renderAgentsTab();
}

// Event wiring
document.querySelectorAll('.tl-range').forEach((b) => b.addEventListener('click', () => {
  agentsRange = b.dataset.range;
  document.querySelectorAll('.tl-range').forEach((o) => o.classList.toggle('active', o === b));
  if (cache[agentsRange]) renderAgentsTab();
  refresh();
}));

$('tl-state-filter')?.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-state]');
  if (b) setStateFilter(b.dataset.state);
});

$('tl-stats')?.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-kpi-filter]');
  if (!b) return;
  const target = b.dataset.kpiFilter;
  setStateFilter(stateFilter === target ? 'all' : target);
});

$('tl-search')?.addEventListener('input', (e) => {
  searchQuery = e.target.value;
  renderAgentsTab();
});

$('tl-body')?.addEventListener('pointermove', showLaneTip);
$('tl-body')?.addEventListener('pointerleave', () => $('tl-tip')?.classList.add('hidden'));
$('tl-body')?.addEventListener('click', showLaneTip);

$('ov-series-toggles')?.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-series]');
  if (!b) return;
  const key = b.dataset.series;
  setOverviewSeries(key, !getPrefs().overviewSeries[key]);
});

$('ov-act-range')?.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-range]');
  if (!b) return;
  setPref('overviewRange', b.dataset.range);
  if (!cache[b.dataset.range]) refresh();
});

let raf = 0;
const scheduleRedraw = () => {
  cancelAnimationFrame(raf);
  raf = requestAnimationFrame(renderAll);
};
const ro = new ResizeObserver(scheduleRedraw);
for (const id of ['tl-body', 'tl-load', 'ov-activity']) {
  const el = $(id);
  if (el) ro.observe(el);
}

subscribePrefs((_, key) => {
  if (key === 'overviewSeries' || key === 'overviewRange' || key === 'widgets' || key === 'reset') {
    if (!cache[getPrefs().overviewRange]) refresh();
    else scheduleRedraw();
  }
});

window.addEventListener('apm:tab', scheduleRedraw);
window.addEventListener('apm:widgets', scheduleRedraw);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });

refresh();
setInterval(refresh, 60_000);
