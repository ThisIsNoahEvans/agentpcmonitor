import { fmtBytes, fmtDur, fmtEta } from './fmt.js';

const DAY = 86_400_000;
const GIB = 1024 ** 3;
const finite = (n) => Number.isFinite(n) && n >= 0;
const pct = (n) => finite(n) && n <= 100;
const name = (pc) => pc.hostname || pc.label || pc.id;
const normalize = (value) => String(value ?? '').trim().toLowerCase();
const availability = {
  online: 'Online', offline: 'Unreachable', stale: 'Telemetry stale',
  connecting: 'Connecting', absent: 'Removed from fleet',
};

function allowance(limits, tool) {
  const accounts = limits?.accounts;
  if (!Array.isArray(accounts)) return null;
  const candidates = accounts.filter((acc) =>
    !tool || [acc?.provider, acc?.kind].some((value) => normalize(value) === tool));
  const values = candidates.map((acc) => {
    if (!acc || acc.stale) return null;
    if (acc.limitReached === true || acc.status === 'limited') return 0;
    if (acc.status && acc.status !== 'ok') return null;
    const windows = [acc.sessionUsedPct, acc.weeklyUsedPct].filter(pct);
    return windows.length ? 100 - Math.max(...windows) : null;
  });
  const known = values.filter(pct);
  if (!known.length || (Math.max(...known) === 0 && values.includes(null))) return null;
  return Math.max(...known);
}

export function recommend(pcs, { os = '', tool = '', freeGiB = 10 } = {}) {
  os = normalize(os);
  tool = normalize(tool);
  const needed = finite(freeGiB) ? freeGiB : 10;
  return pcs.map((pc) => {
    const reasons = [];
    const blocked = [];
    const verify = [];
    let score = 0;
    if (pc.status !== 'online') {
      return { pc, kind: 'blocked', score, reasons: [availability[pc.status] || 'Availability unknown'] };
    }

    if (!pc.platform) (os ? verify : reasons).push('OS unknown');
    else if (os && normalize(pc.platform) !== os && !normalize(pc.platform).startsWith(os + ' ')) {
      blocked.push(`Requires ${os}; reports ${pc.platform}`);
    } else reasons.push(pc.platform);

    if (tool) {
      if (!Array.isArray(pc.tools)) verify.push('Installed tools unknown');
      else if (!pc.tools.some((value) => normalize(value) === tool)) blocked.push(`${tool} is absent from the reported tools`);
      else reasons.push(`${tool} available`);
    }

    const disk = pc.disk;
    if (finite(disk?.used) && disk.total > 0 && disk.total >= disk.used && Number.isFinite(disk.total)) {
      const free = disk.total - disk.used;
      if (free < needed * GIB) blocked.push(`${fmtBytes(free)} free on the monitored volume; needs ${needed} GiB`);
      else reasons.push(`${fmtBytes(free)} free on the monitored volume`);
      score += Math.min(20, free / GIB / 5);
    } else if (needed > 0) verify.push('Free disk space unknown');
    else reasons.push('Free disk space unknown');

    if (pct(pc.cpu)) {
      reasons.push(`${Math.round(pc.cpu)}% CPU used`);
      score += (100 - pc.cpu) / 5;
    } else reasons.push('CPU load unknown');

    const memory = pc.memory;
    const observedPressure = memory?.pressure;
    const pressure = normalize(observedPressure);
    if (['normal', 'moderate', 'high', 'critical', 'warning', 'low'].includes(pressure)) {
      reasons.push(`Memory pressure ${pressure}`);
      score += { low: 20, normal: 20, moderate: 5, warning: 0, high: -10, critical: -25 }[pressure];
    } else if (pct(observedPressure?.someAvg10Pct)) {
      const some = observedPressure.someAvg10Pct;
      const full = observedPressure.fullAvg10Pct;
      reasons.push(`Memory contention ${some}% over 10s${pct(full) ? `, ${full}% full stall` : ''}`);
      score += 20 - Math.min(45, some * 2 + (pct(full) ? full * 3 : 0));
    } else if (pct(observedPressure?.freePct)) {
      reasons.push(`Memory pressure reading ${observedPressure.freePct}% free`);
      score += observedPressure.freePct / 5;
    } else if (finite(memory?.used) && memory.total > 0 && pct(100 * memory.used / memory.total)) {
      const used = 100 * memory.used / memory.total;
      reasons.push(`${Math.round(used)}% RAM used; pressure unknown`);
      score += (100 - used) / 5;
    } else reasons.push('Memory pressure unknown');

    const thermal = normalize(pc.thermal?.state ?? pc.thermal);
    if (['fair', 'serious', 'critical', 'hot', 'throttled'].includes(thermal)) {
      reasons.push(`Thermal pressure ${thermal}`);
      score -= thermal === 'fair' ? 5 : 20;
    } else if (pct(pc.thermal?.speedLimitPct) && pc.thermal.speedLimitPct < 100) {
      reasons.push(`CPU speed limited to ${pc.thermal.speedLimitPct}%`);
      score -= (100 - pc.thermal.speedLimitPct) / 2;
    }

    if (Array.isArray(pc.threads)) {
      const count = pc.threads.filter((thread) => thread?.state === 'running' || thread?.state === 'waiting').length;
      reasons.push(`${count} active agent ${count === 1 ? 'thread' : 'threads'}`);
      score += 15 - Math.min(25, count * 5);
    } else reasons.push('Agent activity unknown');

    const remaining = allowance(pc.limits, tool);
    if (remaining === null) reasons.push('Provider allowance unknown');
    else {
      reasons.push(`${Math.round(remaining)}% headroom on best reported provider account`);
      score += remaining / 5 - 5;
      if (tool && remaining === 0) blocked.push(`Reported ${tool} allowance exhausted`);
    }

    if (pc.battery?.charging === true) {
      reasons.push('Charging');
      score += 10;
    } else if (pc.battery?.charging === false && pct(pc.battery.percent)) {
      reasons.push(`On battery at ${Math.round(pc.battery.percent)}%`);
      score -= pc.battery.percent < 20 ? 20 : 5;
    } else reasons.push('Power source unknown');

    const kind = blocked.length ? 'blocked' : verify.length ? 'verify' : 'match';
    return { pc, kind, score, reasons: [...blocked, ...verify, ...reasons] };
  }).sort((a, b) => {
    const order = { match: 0, verify: 1, blocked: 2 };
    return order[a.kind] - order[b.kind] || b.score - a.score || name(a.pc).localeCompare(name(b.pc));
  });
}

const metrics = [['cpu', 'CPU', '--cpu'], ['memory', 'RAM', '--mem'], ['disk', 'Disk', '--disk']];
const mounted = new WeakMap();

function node(parent, tag, text, className) {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  if (className) el.className = className;
  parent.append(el);
  return el;
}

function draw(canvas, points, end) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const theme = getComputedStyle(canvas);
  for (const [key, , color] of metrics) {
    ctx.strokeStyle = theme.getPropertyValue(color).trim();
    ctx.fillStyle = ctx.strokeStyle;
    ctx.lineWidth = 2;
    let previous = null;
    for (const p of points) {
      if (!pct(p[key]) || p.status !== 'online') {
        previous = null;
        continue;
      }
      const x = 3 + (canvas.width - 6) * (1 - (end - p.t) / DAY);
      const y = 3 + (canvas.height - 6) * (1 - p[key] / 100);
      if (previous && !p.gap && !p.breakBefore) {
        ctx.beginPath();
        ctx.moveTo(...previous);
        ctx.lineTo(x, y);
        ctx.stroke();
      }
      ctx.fillRect(x - 1, y - 1, 2, 2);
      previous = [x, y];
    }
  }
}

function forecastText(forecast) {
  switch (forecast?.status) {
    case 'full': return 'Monitored disk is full';
    case 'ok': return `Disk may fill in ${fmtEta(forecast.etaMs)} at +${fmtBytes(forecast.ratePerHour)}/h`;
    case 'flat': return 'No sustained disk growth';
    case 'insufficient': return 'More continuous disk readings needed for a forecast';
    default: return 'Disk forecast unavailable';
  }
}

function historyCard(parent, pc, summary, end, pick) {
  const card = node(parent, 'article', null, 'fh-card');
  const title = node(card, 'h3');
  if (pick) node(title, 'button', name(pc), 'link-btn').addEventListener('click', () => pick(pc.id));
  else title.textContent = name(pc);
  const points = summary?.points ?? [];
  const last = points.at(-1);
  node(card, 'p', availability[pc.status] || 'Availability unknown', 'fh-meta');
  if (!last) {
    node(card, 'p', 'No history recorded', 'fh-meta');
    return;
  }

  const canvas = node(card, 'canvas');
  canvas.width = 720;
  canvas.height = 180;
  canvas.setAttribute('aria-hidden', 'true');
  draw(canvas, points, end);
  const legend = node(card, 'p', null, 'fh-meta fh-legend');
  for (const [key, label, color] of metrics) {
    const item = node(legend, 'span');
    node(item, 'b').style.backgroundColor = `var(${color})`;
    const readings = points.filter((p) => pct(p[key]));
    let value = 'unknown';
    if (readings.length) {
      const values = readings.map((p) => p[key]);
      const min = Math.min(...values);
      const max = Math.max(...values);
      value = min === max ? `${min}%` : `${min}–${max}%`;
    }
    item.append(`${label} ${value}`);
  }
  node(card, 'p', forecastText(summary.forecast), 'fh-meta');

  const gaps = points.filter((p) => p.event);
  const count = summary.eventCount ?? gaps.length;
  if (!count) return;
  const details = node(card, 'details');
  node(details, 'summary', `${count} availability ${count === 1 ? 'event' : 'events'}`);
  if (count > gaps.length) node(details, 'p', `Showing ${gaps.length} events across the window.`, 'fh-meta');
  const list = node(details, 'ul', null, 'fh-meta');
  for (const p of gaps.slice().reverse()) {
    const when = new Date(p.t).toLocaleString();
    const status = p.status === 'online' ? '' : availability[p.status];
    const gap = p.sleepMs ? `Sleep detected on return (about ${fmtDur(p.sleepMs)})`
      : p.gap ? 'Observation gap, cause unknown' : '';
    node(list, 'li', `${when} · ${[status, gap].filter(Boolean).join(' · ')}`);
  }
}

function createPanel(root) {
  const past = node(root, 'section', null, 'fh card');
  past.setAttribute('data-in', 'history');
  node(node(past, 'div', null, 'card-head'), 'h2', 'Last 24 hours');
  const charts = node(past, 'div', null, 'fh-grid');
  node(past, 'p', 'Breaks in a line are times the PC was not observed.', 'note');
  const section = node(root, 'section', null, 'fh card');
  section.setAttribute('data-in', 'placement');
  node(node(section, 'div', null, 'card-head'), 'h2', 'Where to run work');
  const form = node(section, 'form', null, 'toolbar fh-form');
  form.addEventListener('submit', (event) => event.preventDefault());
  const os = node(node(form, 'label', 'System'), 'input', null, 'input');
  os.placeholder = 'Any';
  const tool = node(node(form, 'label', 'Tool'), 'input', null, 'input');
  tool.placeholder = 'Any, or codex';
  const free = node(node(form, 'label', 'Free disk (GiB)'), 'input', null, 'input');
  free.type = 'number';
  free.min = '0';
  free.step = 'any';
  free.value = '10';
  const matches = node(section, 'div', null, 'rows fh-matches');
  const panel = { sections: [past, section], charts, form, os, tool, free, matches };
  form.addEventListener('input', () => renderMatches(panel));
  return panel;
}

function renderMatches(panel) {
  const { matches, pcs, os, tool, free, snapshot } = panel;
  const candidates = pcs.map((pc) => pc.id === 'local' && pc.limits == null
    ? { ...pc, limits: snapshot.limits }
    : pc);
  const results = recommend(candidates, { os: os.value, tool: tool.value, freeGiB: free.valueAsNumber });
  if (free.validity.badInput || free.validity.rangeUnderflow) {
    panel.matchesSignature = null;
    matches.replaceChildren();
    node(matches, 'p', 'Enter a non-negative amount of free disk space.', 'fh-meta');
    return;
  }
  const signature = JSON.stringify(results.map(({ pc, kind, reasons }) => [pc.id, name(pc), kind, reasons]));
  if (panel.matchesSignature === signature) return;
  panel.matchesSignature = signature;
  matches.replaceChildren();
  if (!results.length) node(matches, 'p', 'No machines in this view.', 'fh-meta');
  for (const [index, { pc, kind, reasons }] of results.entries()) {
    const card = node(matches, 'article', null, `fh-match ${kind}`);
    node(card, 'h3', name(pc));
    const label = { match: index === 0 && results.length > 1 ? 'Top match' : 'Meets known requirements', verify: 'Requirements need verification', blocked: 'Unavailable for this workload' };
    node(card, 'p', label[kind], 'fh-fit');
    node(card, 'p', reasons.join(' · '), 'fh-meta');
  }
}

export function render(root, { snapshot, pcs, scope, view, selectPC }) {
  const visible = view === 'machine';
  let panel = mounted.get(root);
  if (!panel && !visible) return;
  if (!panel) {
    panel = createPanel(root);
    mounted.set(root, panel);
  }
  for (const section of panel.sections) section.hidden = !visible;
  if (!visible) return;
  panel.pcs = scope === 'all' ? pcs : pcs.filter((pc) => pc.id === scope);
  panel.snapshot = snapshot;
  panel.selectPC = selectPC;
  const histories = new Map((snapshot.fleet?.history?.machines ?? []).map((summary) => [summary.id, summary]));
  const charts = panel.pcs.map((pc) => [pc.id, name(pc), pc.status, histories.get(pc.id)]);
  const end = Number.isFinite(snapshot.ts) ? snapshot.ts : Date.now();
  const signature = JSON.stringify([scope, Math.floor(end / 900_000), charts]);
  if (panel.chartsSignature !== signature) {
    panel.chartsSignature = signature;
    panel.charts.replaceChildren();
    if (!panel.pcs.length) node(panel.charts, 'p', 'No machines in this view.', 'fh-meta');
    for (const pc of panel.pcs) {
      historyCard(panel.charts, pc, histories.get(pc.id), end, scope === 'all' ? (id) => panel.selectPC?.(id) : null);
    }
  }
  renderMatches(panel);
}
