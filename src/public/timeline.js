// Interactive Agent Timeline (searchable, filterable, synchronized load crosshair)
// + Overview's interactive Activity chart (range switcher & clickable series toggles).
import { renderInteractiveChart, timeTicks } from './charts.js';
import { openInspector } from './app.js';
import { esc, fmtDateTime, fmtDur, press, setHtml, setText } from './fmt.js';
import { getPrefs, setOverviewSeries, setPref, subscribePrefs } from './prefs.js';
import { getActiveTab } from './tabs.js';

const $ = (id) => document.getElementById(id);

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
    el.innerHTML = '<div class="empty">Turn on CPU, RAM or Agents above</div>';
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
    press(b, Boolean(prefs.overviewSeries[b.dataset.series]));
  }
  for (const b of document.querySelectorAll('#ov-act-range button[data-range]')) {
    press(b, b.dataset.range === prefs.overviewRange);
  }
}

const FILTERS = [['all', 'All'], ['running', 'Running'], ['waiting', 'Waiting'], ['failed', 'Failed']];
const inState = (lane, state) => state === 'all' || lane.intervals.some((iv) => iv.state === state);

function renderStats(d) {
  const { stats, lanes } = d;
  const threads = d.laneCount ?? lanes.length;
  const waited = stats.waitingMs > 0
    ? ` Agents spent ${fmtDur(stats.waitingMs)} waiting for input, ${fmtDur(stats.longestWaitMs)} at the longest.` : '';
  setText($('tl-stats'), stats.runs
    ? `${stats.runs} run${stats.runs === 1 ? '' : 's'} across ${threads} thread${threads === 1 ? '' : 's'}, up to ${stats.peakConcurrency} at once.${waited}`
    : 'No agent runs in this window.');
  setHtml($('tl-state-filter'), FILTERS.map(([id, label]) => `<button type="button" data-state="${id}" data-k="tl-${id}" class="${stateFilter === id ? 'active' : ''}" aria-pressed="${stateFilter === id}">${label}<span class="n num">${lanes.filter((l) => inState(l, id)).length}</span></button>`).join(''));
}

function filteredLanes(d) {
  const q = searchQuery.trim().toLowerCase();
  // Most recent activity first: nobody should scroll past yesterday to see what is running.
  return d.lanes.filter((l) => inState(l, stateFilter) && (!q || `${l.project} ${l.title}`.toLowerCase().includes(q)))
    .sort((a, b) => b.intervals.at(-1).end - a.intervals.at(-1).end);
}

/** Lanes share the load chart's plot area, so one crosshair reads across both. */
function plotPads(width) {
  return width < 640 ? { label: 0, left: 36, right: 28 } : { label: 220, left: 232, right: 28 };
}

function renderLanes(d) {
  const body = $('tl-body');
  if (!body) return;
  const lanes = filteredLanes(d);
  if (!lanes.length) {
    setHtml(body, d.lanes.length ? '<div class="empty">No runs match this filter</div>' : '');
    return;
  }
  const { from, to } = d;
  const span = Math.max(1, to - from);
  const at = (t) => (((t - from) / span) * 100).toFixed(2);
  const pads = plotPads(body.clientWidth);
  body.style.setProperty('--tl-left', `${pads.left}px`);
  body.style.setProperty('--tl-right', `${pads.right}px`);
  body.classList.toggle('stacked', !pads.label);
  const ticks = timeTicks(from, to, Math.max(3, Math.floor((body.clientWidth - pads.left - pads.right) / 85)));
  setHtml(body, `<div class="tl-grid" aria-hidden="true">${ticks.map(([t]) => `<i style="left:${at(t)}%"></i>`).join('')}<b data-tl-xhair hidden></b></div>${lanes.map((l) => {
    const last = l.intervals.at(-1);
    return `<button type="button" class="tl-lane" data-lane="${esc(l.id)}" data-k="lane-${esc(l.id)}">
      <span class="tl-name"><b>${esc(l.title)}</b><small>${esc(l.project || '')}</small><span class="sr">${esc(STATE_LABEL[last?.state] || '')}</span></span>
      <span class="tl-track">${l.intervals.map((iv, j) => `<i class="tl-run ${iv.state}" data-idx="${j}" style="left:${at(iv.start)}%;width:${(((iv.end - iv.start) / span) * 100).toFixed(2)}%"></i>`).join('')}</span></button>`;
  }).join('')}`);
}

function inspectLane(id) {
  const d = cache[agentsRange];
  const lane = d?.lanes.find((l) => l.id === id);
  if (!lane) return;
  const total = (state) => lane.intervals.filter((iv) => iv.state === state).reduce((n, iv) => n + iv.end - iv.start, 0);
  const waiting = total('waiting');
  const runs = lane.intervals.filter((iv) => iv.state !== 'waiting');
  openInspector(lane.title, `
    <div class="kv-grid">
      <div class="kv"><span>Project</span><b>${esc(lane.project || 'None')}</b></div>
      <div class="kv"><span>Runs in the last ${agentsRange === '24h' ? '24 hours' : '7 days'}</span><b class="num">${runs.length}</b></div>
      <div class="kv"><span>Time running</span><b class="num">${fmtDur(runs.reduce((n, iv) => n + iv.end - iv.start, 0))}</b></div>
      <div class="kv"><span>Time waiting</span><b class="num">${waiting ? fmtDur(waiting) : 'None'}</b></div>
    </div>
    <div class="cust-section"><h3>History</h3><ul class="run-list">${[...lane.intervals].reverse().map((iv) => `<li><i class="tl-run ${iv.state}"></i><span>${esc(STATE_LABEL[iv.state] || iv.state)}</span><small>${esc(fmtDateTime(iv.start))}</small><b class="num">${fmtDur(iv.end - iv.start)}</b></li>`).join('')}</ul></div>`);
}

function syncLaneCrosshair(ts) {
  const d = cache[agentsRange];
  const xhair = $('tl-body')?.querySelector('[data-tl-xhair]');
  if (!xhair || !d) return;
  xhair.hidden = ts == null;
  if (ts != null) xhair.style.left = `${(((ts - d.from) / Math.max(1, d.to - d.from)) * 100).toFixed(2)}%`;
}

function renderAgentsTab() {
  const d = cache[agentsRange];
  if (!d || !$('tl-body')?.offsetParent) return;
  renderStats(d);
  renderLanes(d);
  const pads = plotPads($('tl-load').clientWidth);
  renderInteractiveChart($('tl-load'), {
    from: d.from,
    to: d.to,
    leftMax: 100,
    leftUnit: '%',
    leftPad: pads.left,
    rightPad: pads.right,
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
  const lane = d.lanes.find((l) => l.id === rect.closest('.tl-lane')?.dataset.lane);
  const iv = lane?.intervals[Number(rect.dataset.idx)];
  if (!lane || !iv) return tip?.classList.add('hidden');
  tip.innerHTML = `<div class="ct-time">${esc(STATE_LABEL[iv.state] || iv.state)} · ${fmtDur(iv.end - iv.start)}</div>
    <b>${esc(lane.title)}</b><small>${esc(fmtDateTime(iv.start))}</small>`;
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
  renderAgentsTab();
}

// Event wiring
document.querySelectorAll('.tl-range').forEach((b) => b.addEventListener('click', () => {
  agentsRange = b.dataset.range;
  document.querySelectorAll('.tl-range').forEach((o) => press(o, o === b));
  if (cache[agentsRange]) renderAgentsTab();
  refresh();
}));

$('tl-state-filter')?.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-state]');
  if (b) setStateFilter(b.dataset.state);
});

$('tl-search')?.addEventListener('input', (e) => {
  searchQuery = e.target.value;
  renderAgentsTab();
});

$('tl-body')?.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse') showLaneTip(e); });
$('tl-body')?.addEventListener('pointerleave', () => $('tl-tip')?.classList.add('hidden'));
$('tl-body')?.addEventListener('click', (e) => {
  const lane = e.target.closest('.tl-lane');
  if (!lane) return;
  $('tl-tip')?.classList.add('hidden');
  inspectLane(lane.dataset.lane);
});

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
