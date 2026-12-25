// Fleet scope: normalises snapshot.pcs and renders combined (All PCs) and per-PC views.
// Pure string renderers so the shell can test them without a DOM. Peer data is untrusted:
// every string is escaped and every number is checked before it reaches markup.
import { esc, fmtBytes, fmtTokens, fmtUptime } from './fmt.js';

export const VIEWS = ['overview', 'ai', 'agents', 'machine', 'storage'];
const VIEW_NAMES = { overview: 'Overview', ai: 'AI', agents: 'Agents', machine: 'Machine', storage: 'Storage' };
const STATUS = new Set(['online', 'offline', 'stale', 'connecting']);
const MISSING = '—';

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const pct = (used, total) => (num(used) !== null && num(total) > 0 ? (100 * used) / total : null);
const round = (v) => (num(v) === null ? null : Math.min(100, Math.max(0, Math.round(v))));

/* ---------- Data shaping ---------- */

/** Returns every PC with a stable id, synthesising the hub from the host snapshot when absent. */
export function normalizePCs(snapshot) {
  const list = Array.isArray(snapshot?.pcs)
    ? snapshot.pcs.filter((p) => p && typeof p.id === 'string' && p.id)
    : [];
  const out = list.map((p) => ({ ...p, status: STATUS.has(p.status) ? p.status : 'offline' }));
  if (!out.some((p) => p.id === 'local') && snapshot?.system) out.unshift(localFromSnapshot(snapshot));
  const local = out.find((p) => p.id === 'local');
  if (local && num(local.seen) === null && num(snapshot?.ts) !== null) local.seen = snapshot.ts;
  return out;
}

function localFromSnapshot(s) {
  const { host = {}, cpu = {}, memory = {} } = s.system || {};
  const root = s.storage?.filesystems?.find((d) => d.mount === '/');
  return {
    id: 'local', status: 'online', hostname: host.hostname || 'This hub', platform: host.platform === 'linux' ? 'Linux' : host.platform,
    uptime: host.uptimeSec, model: cpu.model, cores: cpu.cores, cpu: cpu.usagePct,
    memory: num(memory.total) ? { total: memory.total, used: memory.used } : null,
    disk: root ? { root: '/', total: root.totalBytes, used: root.usedBytes } : null,
    threads: null,
  };
}

/**
 * Applies one SSE tick's fleet sections (#54). Tick PCs carry no extensions, so each PC keeps
 * its last extensions by id; tick.pcExtensions sends only changed ids (null clears one) and
 * tick.fleet only changed feature keys (null removes one). PCs that leave the list lose theirs.
 */
export function applyFleetDelta(prev, d) {
  const ext = new Map();
  for (const p of Array.isArray(prev?.pcs) ? prev.pcs : []) if (p?.extensions) ext.set(p.id, p.extensions);
  const changes = d?.pcExtensions && typeof d.pcExtensions === 'object' ? d.pcExtensions : null;
  if (changes) for (const [id, value] of Object.entries(changes)) value == null ? ext.delete(id) : ext.set(id, value);
  const source = d?.pcs ?? prev?.pcs;
  const pcs = Array.isArray(source) && (d?.pcs || changes)
    ? source.map((p) => {
      if (!p || typeof p !== 'object') return p;
      const { extensions: own, ...base } = p;
      const e = d.pcs && own ? own : ext.get(p.id);
      return e ? { ...base, extensions: e } : base;
    })
    : source;
  let fleet = prev?.fleet;
  if (d?.fleet && typeof d.fleet === 'object') {
    fleet = { ...(prev?.fleet || {}) };
    for (const [name, value] of Object.entries(d.fleet)) {
      if (value == null) delete fleet[name];
      else fleet[name] = value;
    }
  }
  return { pcs, fleet };
}

/** PCs in scope: every PC for 'all', otherwise the one selected PC (or none if it vanished). */
export function scopedPCs(pcs, scope) {
  return scope === 'all' ? pcs : pcs.filter((p) => p.id === scope);
}

export function pcName(pc) {
  return (pc?.hostname || pc?.id || 'Unknown PC').replace(/(.)\.local$/i, '$1');
}

function threadState(t) {
  const s = String(t?.state || '').toLowerCase();
  if (s === 'waiting') return 'waiting';
  if (s === 'failed' || s === 'error' || s === 'errored') return 'failed';
  return 'running';
}

/** Hub AI accounts live in the host snapshot; peers may report their own via pc.limits. */
export function pcAccounts(pc, snapshot) {
  const src = pc.limits ?? (pc.id === 'local' ? snapshot?.limits : null);
  const accounts = Array.isArray(src) ? src : src?.accounts;
  return Array.isArray(accounts) ? accounts.filter((a) => a && typeof a === 'object') : null;
}

function processList(pc) {
  const p = pc.processes;
  const list = Array.isArray(p) ? p : Array.isArray(p?.top) ? p.top : Array.isArray(p?.topCpu) ? p.topCpu : null;
  const total = num(p?.totalCount) ?? num(p?.total) ?? (Array.isArray(p) ? p.length : null);
  return { list, total };
}

function worktreeList(pc) {
  const w = pc.worktrees;
  const list = Array.isArray(w) ? w : Array.isArray(w?.items) ? w.items : Array.isArray(w?.worktrees) ? w.worktrees : null;
  return { list, total: num(w?.total) ?? num(w?.count) ?? list?.length ?? null };
}

function thermalInfo(pc) {
  const t = pc.thermal;
  if (t == null) return null;
  const temp = num(t) ?? num(t.cpuC) ?? num(t.tempC) ?? num(t.celsius)
    ?? (Array.isArray(t.sensors) ? t.sensors.reduce((max, x) => (num(x?.tempC) !== null && (max === null || x.tempC > max) ? x.tempC : max), null) : null);
  const state = typeof t === 'object' && typeof t.state === 'string' ? t.state : null;
  const sev = temp !== null ? (temp >= 90 ? 'bad' : temp >= 80 ? 'warn' : '')
    : /critical|serious/i.test(state || '') ? (/critical/i.test(state) ? 'bad' : 'warn') : '';
  const limit = num(t.speedLimitPct);
  const text = [temp !== null ? `${Math.round(temp)}°C` : '', state || '', limit !== null ? (limit < 100 ? `CPU limited to ${limit}%` : 'Full speed') : ''].filter(Boolean).join(' · ');
  return text ? { text, sev } : null;
}

function pressureInfo(pc) {
  const p = pc.memory?.pressure;
  if (p == null) return null;
  if (num(p) !== null) return { text: `${Math.round(p)}%`, sev: p >= 90 ? 'bad' : p >= 70 ? 'warn' : '' };
  if (typeof p === 'object') {
    const some = num(p.someAvg10Pct);
    if (some !== null) {
      const full = num(p.fullAvg10Pct);
      return { text: `${Math.round(some)}% stalled`, sev: full >= 20 ? 'bad' : some >= 40 ? 'warn' : '' };
    }
    const free = num(p.freePct);
    return free === null ? null : { text: `${Math.round(free)}% free`, sev: free <= 5 ? 'bad' : free <= 12 ? 'warn' : '' };
  }
  const s = String(p);
  return { text: s, sev: /critical|high|red/i.test(s) ? 'bad' : /warn|medium|yellow/i.test(s) ? 'warn' : '' };
}

function batteryInfo(pc) {
  const b = pc.battery;
  if (!b || num(b.percent) === null) return null;
  const p = Math.round(b.percent);
  return { text: `${p}%${b.charging ? ' · charging' : ''}`, sev: !b.charging && p <= 10 ? 'bad' : !b.charging && p <= 20 ? 'warn' : '' };
}

/** "Live", "2m ago" … minute resolution so periodic re-renders do not churn the DOM. */
export function freshness(pc, now = Date.now()) {
  const seen = num(pc.seen);
  if (seen === null) return pc.status === 'connecting' ? 'Connecting' : 'Never reported';
  const s = Math.max(0, (now - seen) / 1000);
  if (pc.status === 'online' && s < 60) return 'Live';
  if (s < 60) return 'Under 1m ago';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/** Attention items across the given PCs, worst first. */
export function fleetAttention(pcs, snapshot) {
  const out = [];
  const add = (sev, pc, tab, text) => out.push({ sev, scope: pc.id, tab, text: `${pcName(pc)}: ${text}` });
  for (const pc of pcs) {
    if (pc.status === 'offline') add('bad', pc, 'overview', pc.seen ? 'offline' : 'unreachable');
    else if (pc.status === 'stale') add('warn', pc, 'overview', 'samples stale');
    if (pc.status !== 'online') continue;
    const cpu = round(pc.cpu);
    const mem = round(pct(pc.memory?.used, pc.memory?.total));
    const disk = round(pct(pc.disk?.used, pc.disk?.total));
    if (disk !== null && disk >= 85) add(disk >= 95 ? 'bad' : 'warn', pc, 'storage', `disk ${disk}%`);
    if (mem !== null && mem >= 85) add(mem >= 95 ? 'bad' : 'warn', pc, 'machine', `memory ${mem}%`);
    if (cpu !== null && cpu >= 95) add('warn', pc, 'machine', `CPU ${cpu}%`);
    const pressure = pressureInfo(pc);
    if (pressure?.sev) add(pressure.sev, pc, 'machine', `memory pressure ${pressure.text}`);
    const thermal = thermalInfo(pc);
    if (thermal?.sev) add(thermal.sev, pc, 'machine', `thermal ${thermal.text}`);
    const battery = batteryInfo(pc);
    if (battery?.sev) add(battery.sev, pc, 'machine', `battery ${battery.text}`);
    const threads = Array.isArray(pc.threads) ? pc.threads : [];
    const failed = threads.filter((t) => threadState(t) === 'failed').length;
    const waiting = threads.filter((t) => threadState(t) === 'waiting').length;
    if (failed) add('bad', pc, 'agents', `${failed} failed thread${failed > 1 ? 's' : ''}`);
    if (waiting) add('warn', pc, 'agents', `${waiting} waiting for input`);
    const accounts = pc.id === 'local' ? null : pcAccounts(pc, snapshot);
    const capped = accounts?.filter((a) => a.limitReached).length || 0;
    if (capped) add('warn', pc, 'ai', `${capped} AI account${capped > 1 ? 's' : ''} capped`);
  }
  return out.sort((a, b) => (a.sev === b.sev ? 0 : a.sev === 'bad' ? -1 : 1));
}

/**
 * Fleet attention plus the hub's richer host checks (runners, SMART, AI limits…), which
 * replace the hub's generic disk and memory items so nothing is reported twice.
 */
export function combinedAttention(pcs, snapshot, hostItems = null) {
  const hub = pcs.find((p) => p.id === 'local');
  const items = fleetAttention(pcs, snapshot)
    .filter((a) => !(hostItems && a.scope === 'local' && (a.tab === 'storage' || a.tab === 'machine')));
  if (hub && Array.isArray(hostItems)) {
    for (const h of hostItems) items.push({ sev: h.sev, scope: 'local', tab: h.tab, highlight: h.highlight || null, text: `${pcName(hub)}: ${h.text}` });
  }
  return items.sort((a, b) => (a.sev === b.sev ? 0 : a.sev === 'bad' ? -1 : 1));
}

/** Short status for scope selector rows. */
export function scopeMeta(pc) {
  if (pc.status !== 'online') return pc.status === 'connecting' ? 'Connecting' : pc.status === 'stale' ? 'Stale' : 'Offline';
  const threads = Array.isArray(pc.threads) ? pc.threads : null;
  if (!threads) return 'Online';
  const waiting = threads.filter((t) => threadState(t) === 'waiting').length;
  return waiting ? `${waiting} waiting` : threads.length ? `${threads.length} running` : 'Idle';
}

/** Rail badge for a view in a fleet scope ({t, c}). */
export function navMeta(view, pcs, snapshot) {
  const live = pcs.filter((p) => p.status === 'online');
  if (view === 'agents') {
    const reporting = live.filter((p) => Array.isArray(p.threads));
    if (!reporting.length) return { t: '', c: '' };
    const threads = reporting.flatMap((p) => p.threads);
    const failed = threads.filter((t) => threadState(t) === 'failed').length;
    const waiting = threads.filter((t) => threadState(t) === 'waiting').length;
    return failed ? { t: `${failed} failed`, c: 'bad' } : waiting ? { t: `${waiting} wait`, c: 'warn' } : { t: String(threads.length), c: threads.length ? 'ok' : '' };
  }
  if (view === 'machine') {
    const down = pcs.length - live.length;
    return pcs.length === 1 ? { t: '', c: '' } : { t: `${live.length}/${pcs.length}`, c: down ? 'warn' : '' };
  }
  if (view === 'storage') {
    const worst = Math.max(-1, ...live.map((p) => round(pct(p.disk?.used, p.disk?.total)) ?? -1));
    return worst < 0 ? { t: '', c: '' } : { t: `${worst}%`, c: worst >= 95 ? 'bad' : worst >= 85 ? 'warn' : '' };
  }
  if (view === 'ai') {
    const accounts = pcs.flatMap((p) => pcAccounts(p, snapshot) || []);
    const capped = accounts.filter((a) => a.limitReached).length;
    return capped ? { t: `${capped} cap`, c: 'bad' } : accounts.length ? { t: String(accounts.length), c: '' } : { t: '', c: '' };
  }
  return { t: '', c: '' };
}

/* ---------- Markup helpers ---------- */

function meter(label, value, extra = '') {
  const n = round(value);
  const tone = n === null ? 'missing' : n >= 95 ? 'critical' : n >= 85 ? 'high' : '';
  return `<span class="pc-meter ${tone}"><small>${esc(label)}</small>
    <b>${n === null ? MISSING : `${n}%`}</b>
    <span aria-hidden="true"><i style="width:${n ?? 0}%"></i></span>${extra}</span>`;
}

const statusChip = (status) => `<span class="pc-status ${esc(status)}">${esc(status)}</span>`;
const drill = (pc, label, view) =>
  `<button type="button" class="btn" data-scope-select="${esc(pc.id)}"${view ? ` data-view="${esc(view)}"` : ''} data-k="drill-${esc(pc.id)}-${esc(view || '')}">${esc(label)}</button>`;
const unavailable = (what, pc) => `<p class="fv-missing">${esc(what)} not reported${pc?.platform ? ` by ${esc(pc.platform)}` : ''}</p>`;
const dl = (rows) => `<dl class="fv-dl">${rows.map(([k, v, cls = '']) => `<div><dt>${esc(k)}</dt><dd class="${cls}">${v ?? MISSING}</dd></div>`).join('')}</dl>`;

function capacity(metric) {
  return num(metric?.total) ? `${fmtBytes(metric.used)} / ${fmtBytes(metric.total)}` : MISSING;
}

function safeUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url) ? url : null;
}

function ageText(ts, now) {
  const t = typeof ts === 'number' ? ts : Date.parse(ts);
  if (!Number.isFinite(t)) return '';
  const m = Math.floor(Math.max(0, now - t) / 60000);
  return m < 1 ? 'now' : m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`;
}

function resources(r) {
  if (!r || typeof r !== 'object') return '';
  const cpu = num(r.cpu) ?? num(r.cpuPct);
  const mem = num(r.memory) ?? num(r.rss) ?? num(r.rssBytes);
  return [cpu !== null ? `${Math.round(cpu)}% CPU` : '', mem !== null ? fmtBytes(mem) : ''].filter(Boolean).join(' · ');
}

const STATE_LABEL = { running: 'Running', waiting: 'Waiting', failed: 'Failed' };

function threadRow(t, pc, now, withPc) {
  const state = threadState(t);
  const url = safeUrl(t.url);
  const title = esc(t.title || 'Untitled thread');
  const sub = [withPc ? esc(pcName(pc)) : '', esc(t.project || ''), esc(resources(t.resources)), ageText(t.updatedAt, now)].filter(Boolean).join(' · ');
  return `<li class="fv-thread ${state}">
    <span class="fv-thread-main"><strong>${url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${title}</a>` : title}</strong>
    <small>${sub}</small></span>
    <span class="pc-status ${state}">${STATE_LABEL[state]}</span></li>`;
}

function threadsFor(pc) {
  if (pc.status !== 'online') return { list: null, reason: pc.seen ? 'Current activity unavailable while the PC is ' + pc.status : 'No sample yet' };
  if (!Array.isArray(pc.threads)) return { list: null, reason: 'T3 data unavailable' };
  const order = { failed: 0, waiting: 1, running: 2 };
  return { list: [...pc.threads].sort((a, b) => order[threadState(a)] - order[threadState(b)]), reason: '' };
}

function summary(pcs, attention) {
  const online = pcs.filter((p) => p.status === 'online');
  const reporting = online.filter((p) => Array.isArray(p.threads));
  const threads = reporting.flatMap((p) => p.threads);
  const has = reporting.length > 0;
  const waiting = threads.filter((t) => threadState(t) === 'waiting').length;
  const failed = threads.filter((t) => threadState(t) === 'failed').length;
  const coverage = reporting.length < pcs.length
    ? `<small class="coverage">T3 data from ${reporting.length} of ${pcs.length} PCs</small>` : '';
  return `<div class="pc-summary">
    <span><b>${online.length}<small> / ${pcs.length}</small></b> PCs online</span>
    <span><b>${has ? threads.length - waiting - failed : MISSING}</b> Running</span>
    <span class="${waiting ? 'waiting' : ''}"><b>${has ? waiting : MISSING}</b> Waiting for input</span>
    <span class="${attention.some((a) => a.sev === 'bad') ? 'bad' : attention.length ? 'waiting' : ''}"><b>${attention.length}</b> Need attention</span>${coverage}</div>`;
}

/** 24-hour trace behind a meter. Gaps in the record stay gaps. */
function trace(history, key) {
  const pts = Array.isArray(history?.points) ? history.points : [];
  const end = num(pts.at(-1)?.t);
  // Under two hours of readings is a dot at the edge, not a trend.
  if (end === null || !(end - num(pts[0]?.t) >= 7_200_000)) return '';
  const from = end - 86_400_000;
  let d = '';
  let pen = false;
  for (const p of pts) {
    const v = num(p?.[key]);
    if (v === null || num(p?.t) === null || p.t < from) { pen = false; continue; }
    if (p.gap) pen = false;
    d += `${pen ? 'L' : 'M'}${(((p.t - from) / 86_400_000) * 100).toFixed(1)} ${(24 - (Math.min(100, Math.max(0, v)) / 100) * 22).toFixed(1)}`;
    pen = true;
  }
  return d ? `<svg class="pc-trace" viewBox="0 0 100 25" preserveAspectRatio="none" aria-hidden="true"><path d="${d}"/></svg>` : '';
}

export function attentionList(items) {
  if (!items.length) return '<p class="fv-ok">Nothing needs attention</p>';
  return `<ul class="fv-attention">${items.map((a, i) => `<li class="${a.sev}">
    <button type="button" data-scope-select="${esc(a.scope)}" data-view="${esc(a.tab)}"${a.highlight ? ` data-highlight="${esc(a.highlight)}"` : ''} data-k="att-${i}">
      <i aria-hidden="true"></i><span>${esc(a.text)}</span><small>${esc(VIEW_NAMES[a.tab])}</small></button></li>`).join('')}</ul>`;
}

const BOARD_HEAD = '<div class="pc-columns" aria-hidden="true"><span>Computer</span><span>Status</span><span>CPU, 24h</span><span>Memory, 24h</span><span>Disk, 24h</span><span>T3 threads</span></div>';

function counts(pc) {
  if (pc.status !== 'online') return MISSING;
  if (!Array.isArray(pc.threads)) return 'Unavailable';
  const waiting = pc.threads.filter((t) => threadState(t) === 'waiting').length;
  const failed = pc.threads.filter((t) => threadState(t) === 'failed').length;
  return `${pc.threads.length - waiting - failed} running${waiting ? `<em>${waiting} waiting</em>` : ''}${failed ? `<em class="bad">${failed} failed</em>` : ''}`;
}

function board(pcs, view, now, snapshot = null) {
  const histories = new Map((snapshot?.fleet?.history?.machines || []).map((m) => [m.id, m]));
  return `<div class="pc-list" role="list">${BOARD_HEAD}${pcs.map((pc) => {
    const live = pc.status === 'online';
    const past = histories.get(pc.id);
    return `<button type="button" role="listitem" class="pc-row" data-scope-select="${esc(pc.id)}" data-view="${esc(view)}" data-k="row-${esc(pc.id)}"
      aria-label="${esc(`Open ${pcName(pc)}`)}">
      <span class="pc-name"><strong>${esc(pcName(pc))}</strong>
        <small>${esc(pc.platform || 'SSH')}${pc.id === 'local' ? ' · Hub' : ''} · ${esc(freshness(pc, now))}</small></span>
      ${statusChip(pc.status)}
      ${meter('CPU', live ? pc.cpu : null, trace(past, 'cpu'))}
      ${meter('Memory', live ? pct(pc.memory?.used, pc.memory?.total) : null, trace(past, 'memory'))}
      ${meter('Disk', live ? pct(pc.disk?.used, pc.disk?.total) : null, trace(past, 'disk'))}
      <span class="pc-runs">${counts(pc)}</span></button>`;
  }).join('')}</div>`;
}

function section(title, body, extra = '') {
  return `<section class="fv-section"><div class="fv-head"><h2>${esc(title)}</h2>${extra}</div>${body}</section>`;
}

/* ---------- All PCs views ---------- */

function allOverview(pcs, snapshot, now, hostAttention) {
  const attention = combinedAttention(pcs, snapshot, hostAttention);
  const work = pcs.flatMap((pc) => (threadsFor(pc).list || []).map((t) => ({ t, pc })));
  const order = { failed: 0, waiting: 1, running: 2 };
  work.sort((a, b) => order[threadState(a.t)] - order[threadState(b.t)]);
  const shown = work.slice(0, 12);
  const more = work.length - shown.length;
  return summary(pcs, attention)
    + section('Needs attention', attentionList(attention))
    + section('Computers', board(pcs, 'overview', now, snapshot))
    + section('Active work', shown.length
      ? `<ul class="fv-threads">${shown.map(({ t, pc }) => threadRow(t, pc, now, true)).join('')}</ul>${more > 0 ? `<a class="link-btn" href="#agents" data-goto="agents">${more} more in Agents</a>` : ''}`
      : `<p class="fv-missing">${pcs.some((p) => p.status === 'online' && Array.isArray(p.threads)) ? 'No active threads' : 'T3 data unavailable'}</p>`);
}

function allAgents(pcs, snapshot, now) {
  return summary(pcs, fleetAttention(pcs, snapshot).filter((a) => a.tab === 'agents'))
    + pcs.map((pc) => {
      const { list, reason } = threadsFor(pc);
      return section(pcName(pc), list ? (list.length ? `<ul class="fv-threads">${list.map((t) => threadRow(t, pc, now, false)).join('')}</ul>` : '<p class="fv-missing">No active threads</p>') : `<p class="fv-missing">${esc(reason)}</p>`,
        `${statusChip(pc.status)}<span class="fv-fresh">${esc(freshness(pc, now))}</span>${drill(pc, 'Open', 'agents')}`);
    }).join('');
}

function accountRows(accounts) {
  if (!accounts.length) return '<p class="fv-missing">No accounts reported</p>';
  return `<ul class="fv-accounts">${accounts.map((a) => {
    const s = round(a.sessionUsedPct);
    const w = round(a.weeklyUsedPct);
    const state = a.limitReached ? '<span class="tag bad">At limit</span>' : a.status === 'error' ? '<span class="tag warn">Error</span>' : a.status === 'untracked' ? '<span class="tag">Untracked</span>' : '';
    return `<li><span class="fv-acct">${esc(a.label || a.id || 'Account')}${state}</span>${meter('5h used', s)}${meter('Week used', w)}</li>`;
  }).join('')}</ul>`;
}

function usageLine(pc) {
  const u = pc.usage;
  if (u == null) return null;
  const day = num(u.total?.today?.tokens);
  const week = num(u.total?.week?.tokens);
  if (day !== null && week !== null) return `${fmtTokens(day)} tokens today, ${fmtTokens(week)} in 7 days`;
  const tokens = num(u.totalTokens) ?? num(u.tokens) ?? num(u.today?.tokens);
  return tokens !== null ? `${Intl.NumberFormat().format(tokens)} tokens` : 'Reported';
}

function aiBlock(pc, snapshot) {
  const tools = Array.isArray(pc.tools) ? pc.tools.filter((t) => typeof t === 'string') : null;
  const accounts = pcAccounts(pc, snapshot);
  return dl([
    ['Agent tools', tools ? (tools.length ? `<span class="fv-chips">${tools.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</span>` : 'None found') : 'Not reported'],
    ['Usage', esc(usageLine(pc) ?? 'Not reported')],
  ]) + (accounts ? accountRows(accounts) : unavailable('AI limits', pc));
}

function allAI(pcs, snapshot, now) {
  return pcs.map((pc) => section(pcName(pc), aiBlock(pc, snapshot),
    `${statusChip(pc.status)}<span class="fv-fresh">${esc(freshness(pc, now))}</span>${drill(pc, 'Open', 'ai')}`)).join('');
}

function machineRows(pc, now) {
  const live = pc.status === 'online';
  const pressure = pressureInfo(pc);
  const thermal = thermalInfo(pc);
  const battery = batteryInfo(pc);
  const procs = processList(pc);
  return [
    ['Processor', esc(pc.model || '') || null],
    ['Logical cores', num(pc.cores) ?? null],
    ['CPU', live && round(pc.cpu) !== null ? `${round(pc.cpu)}%` : null],
    ['Memory', capacity(pc.memory)],
    ['Memory pressure', pressure ? esc(pressure.text) : 'Not reported', pressure?.sev],
    ['Thermal', thermal ? esc(thermal.text) : 'Not reported', thermal?.sev],
    ['Battery', battery ? esc(battery.text) : 'Not reported', battery?.sev],
    ['Processes', procs.total !== null ? String(procs.total) : 'Not reported'],
    ['Uptime', num(pc.uptime) !== null ? fmtUptime(pc.uptime) : null],
    ['Last sample', num(pc.seen) !== null ? esc(`${new Date(pc.seen).toLocaleString()} · ${freshness(pc, now)}`) : esc(freshness(pc, now))],
  ];
}

function allMachine(pcs, snapshot, now) {
  return section('Capacity', board(pcs, 'machine', now, snapshot))
    + `<div class="fv-cards">${pcs.map((pc) => `<article class="fv-card">
      <div class="fv-head"><h2>${esc(pcName(pc))}</h2>${statusChip(pc.status)}${drill(pc, 'Open', 'machine')}</div>
      ${pc.status === 'online' ? '' : '<p class="fv-missing">Last known system</p>'}${dl(machineRows(pc, now))}</article>`).join('')}</div>`;
}

function diskBlock(pc) {
  const used = round(pct(pc.disk?.used, pc.disk?.total));
  const wt = worktreeList(pc);
  return `<div class="fv-disk">${meter(`Disk ${pc.disk?.root || ''}`.trim(), used)}
    <span>${num(pc.disk?.total) ? `${fmtBytes(pc.disk.total - pc.disk.used)} free of ${fmtBytes(pc.disk.total)}` : 'Disk not reported'}</span></div>`
    + dl([['Worktrees', wt.total !== null ? String(wt.total) : 'Not reported']]);
}

function allStorage(pcs, now) {
  return pcs.map((pc) => section(pcName(pc), diskBlock(pc),
    `${statusChip(pc.status)}<span class="fv-fresh">${esc(freshness(pc, now))}</span>${drill(pc, 'Open', 'storage')}`)).join('');
}

/* ---------- Single remote PC views ---------- */

function peerHeader(pc, now) {
  const note = pc.status === 'online' ? 'Read-only samples over SSH. Hub controls do not apply here.'
    : pc.status === 'connecting' ? 'Connecting over SSH…'
      : pc.seen ? `No response over SSH. Showing last known values from ${freshness(pc, now).toLowerCase()}.`
        : 'No response over SSH. Retrying automatically.';
  return `<div class="pc-title"><div><h2>${esc(pcName(pc))}</h2>
    <p>${statusChip(pc.status)} <span class="fv-fresh">${esc(pc.platform || 'SSH')} · ${esc(freshness(pc, now))}</span></p></div>
    <button type="button" class="btn" data-scope-select="all" data-k="back-all">All PCs</button></div>
    <p class="fv-note">${esc(note)}</p>`;
}

function peerThreads(pc, now) {
  const { list, reason } = threadsFor(pc);
  return list ? (list.length ? `<ul class="fv-threads">${list.map((t) => threadRow(t, pc, now, false)).join('')}</ul>` : '<p class="fv-missing">No active threads</p>') : `<p class="fv-missing">${esc(reason)}</p>`;
}

const OVERVIEW_ROWS = new Set(['Processor', 'Logical cores', 'Memory', 'Battery', 'Uptime', 'Last sample']);

export function scopedRunners(data, scope) {
  // Preserve the hub's combined view, including installations with runner-only peers.
  if (scope === 'local' || scope === 'all') return data;
  const runners = data.runners.filter(r => r.pcId === scope);
  const names = new Set(runners.map(r => r.name));
  const alerts = data.alerts.filter(a => a.pcId === scope || names.has(a.runner));
  const summary = {
    total: runners.length,
    active: runners.filter(r => r.service.active).length,
    busy: runners.filter(r => r.busy).length,
    standby: runners.filter(r => r.state === 'standby').length,
    down: runners.filter(r => r.state === 'down').length,
    totalWorkBytes: runners.reduce((sum, r) => sum + r.workBytes, 0),
  };
  return { runners, alerts, summary };
}

function peerView(view, pc, snapshot, now) {
  const head = peerHeader(pc, now);
  if (!pc.seen && pc.status !== 'online') return head;
  const live = pc.status === 'online';
  if (view === 'agents') return head + section('T3 threads', peerThreads(pc, now));
  if (view === 'ai') return head + section('AI', aiBlock(pc, snapshot));
  if (view === 'storage') {
    const wt = worktreeList(pc);
    const rows = wt.list?.slice(0, 40).map((w) => `<li><span><strong>${esc(w?.name || w?.branch || w?.path || 'Worktree')}</strong><small>${esc(w?.project || w?.path || '')}</small></span>${num(w?.bytes) !== null ? `<span>${fmtBytes(w.bytes)}</span>` : ''}</li>`).join('');
    return head + section(live ? 'Disk' : 'Last known disk', diskBlock(pc))
      + section('Worktrees', rows ? `<ul class="fv-list">${rows}</ul>` : unavailable('Worktrees', pc));
  }
  if (view === 'machine') {
    const procs = processList(pc).list?.slice(0, 15).map((p) => {
      const cpu = num(p?.cpu) ?? num(p?.cpuPct);
      const mem = num(p?.memory) ?? num(p?.rss) ?? num(p?.rssBytes);
      return `<li><span><strong>${esc(p?.name || p?.comm || p?.command || 'process')}</strong>${num(p?.pid) !== null ? `<small>PID ${p.pid}</small>` : ''}</span>
        <span>${cpu !== null ? `${cpu.toFixed(1)}%` : MISSING} · ${mem !== null ? fmtBytes(mem) : MISSING}</span></li>`;
    }).join('');
    return head + section(live ? 'System' : 'Last known system', dl(machineRows(pc, now)))
      + section('Top processes', procs ? `<ul class="fv-list">${procs}</ul>` : unavailable('Processes', pc));
  }
  const attention = fleetAttention([pc], snapshot);
  const rows = snapshot?.runners?.runners?.filter(r => r.pcId === pc.id) || [];
  const link = rows.length
    ? `<button type="button" class="btn" data-goto="machine" data-goto-sub="runners">GitHub runners · ${rows.length} total · ${rows.filter(r => r.busy).length} busy</button>`
    : '';
  return head + link + `<div class="fv-meters">${meter('CPU', live ? pc.cpu : null)}${meter('Memory', live ? pct(pc.memory?.used, pc.memory?.total) : null)}${meter('Disk', live ? pct(pc.disk?.used, pc.disk?.total) : null)}</div>`
    + section('Needs attention', attentionList(attention))
    + `<div class="pc-split">${section('T3 threads', peerThreads(pc, now))}${section(live ? 'System' : 'Last known system', dl(machineRows(pc, now).filter(([k]) => OVERVIEW_ROWS.has(k))))}</div>`;
}

/**
 * Scope view markup for one dashboard view. Empty string for the hub in its own scope,
 * where the rich host panels take over.
 */
export function renderScopeView(view, scope, pcs, { snapshot = null, now = Date.now(), hostAttention = null } = {}) {
  if (!pcs.length) return '<p class="fv-missing">Waiting for the first sample…</p>';
  if (scope === 'all') {
    if (view === 'agents') return allAgents(pcs, snapshot, now);
    if (view === 'ai') return allAI(pcs, snapshot, now);
    if (view === 'machine') return allMachine(pcs, snapshot, now);
    if (view === 'storage') return allStorage(pcs, now);
    return allOverview(pcs, snapshot, now, hostAttention);
  }
  const pc = pcs.find((p) => p.id === scope);
  if (!pc) return '<p class="fv-missing">This PC is no longer configured.</p><button type="button" class="btn" data-scope-select="all">All PCs</button>';
  if (pc.id === 'local') return '';
  return peerView(view, pc, snapshot, now);
}
