const $ = (id) => document.getElementById(id);

let history = [];
let snap = null;
let procMode = 'cpu';

const C = { cpu: '#4cc9f0', mem: '#3ddc97', gpu: '#a78bfa', disk: '#f59e0b', ok: '#3ddc97', warn: '#f5b942', bad: '#ff6b6b' };

const esc = (s) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function fmtBytes(b) {
  if (!Number.isFinite(b) || b < 0) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return `${b >= 100 || i === 0 ? b.toFixed(0) : b.toFixed(1)} ${u[i]}`;
}
const fmtRate = (bps) => `${fmtBytes(bps || 0)}/s`;

function fmtUptime(sec) {
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}
function ago(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, (Date.now() - t) / 1000);
  return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86400)}d ago`;
}
function resetIn(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const s = Math.floor((t - Date.now()) / 1000);
  if (s <= 0) return 'resetting';
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return `resets in ${d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`}`;
}
const level = (p) => (p >= 90 ? C.bad : p >= 70 ? C.warn : null);

function spark(values, color, max = 100) {
  const w = 300, h = 64;
  if (values.length < 2) return `<svg class="spark" viewBox="0 0 ${w} ${h}"></svg>`;
  const n = values.length;
  const pts = values.map((v, i) => `${((i / (n - 1)) * w).toFixed(1)},${(h - 2 - (Math.min(max, Math.max(0, v || 0)) / max) * (h - 6)).toFixed(1)}`).join(' ');
  const id = `g${color.slice(1)}`;
  return `<svg class="spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
    <defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${color}" stop-opacity=".35"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></linearGradient></defs>
    <polygon points="0,${h} ${pts} ${w},${h}" fill="url(#${id})"/>
    <polyline points="${pts}" fill="none" stroke="${color}" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round"/>
  </svg>`;
}
const bar = (pct, color) => `<div class="bar"><span style="width:${Math.min(100, Math.max(0, pct)).toFixed(1)}%;background:${color}"></span></div>`;

function ring(pct, label, resetIso) {
  const r = 42, c = 2 * Math.PI * r;
  const v = pct == null ? 0 : Math.min(100, Math.max(0, pct));
  const col = pct == null ? '#3a4152' : level(pct) || C.ok;
  return `<div class="ring">
    <svg viewBox="0 0 100 100">
      <circle cx="50" cy="50" r="${r}" fill="none" stroke="#232a38" stroke-width="9"/>
      <circle cx="50" cy="50" r="${r}" fill="none" stroke="${col}" stroke-width="9" stroke-linecap="round"
        stroke-dasharray="${c.toFixed(1)}" stroke-dashoffset="${(c * (1 - v / 100)).toFixed(1)}" transform="rotate(-90 50 50)"/>
      <text x="50" y="50" text-anchor="middle" dominant-baseline="central" fill="#e8ebf2" font-size="22" font-weight="700">${pct == null ? '–' : `${Math.round(pct)}%`}</text>
    </svg>
    <span class="rl">${label}</span>
    <span class="rr">${esc(resetIn(resetIso) || '—')}</span>
  </div>`;
}

/* ---------- sections ---------- */

function renderHero(s) {
  const { system, hardware, storage, processes } = s;
  const cpu = system.cpu, mem = system.memory, gpu = hardware.gpu;
  const temp = (hardware.sensors.find((x) => x.chip === 'CPU' && x.label === 'Tctl') || hardware.sensors.find((x) => x.chip === 'CPU'))?.tempC;

  $('m-cpu').innerHTML = `
    <div class="label"><span>CPU</span><span class="temp">${temp != null ? `${temp}°C` : ''}</span></div>
    <div class="value num">${cpu.usagePct.toFixed(0)}<small>%</small></div>
    ${spark(history.map((p) => p.cpuPct), C.cpu)}
    <div class="cores">${cpu.perCorePct.map((p) => `<span title="Thread ${p}%" style="height:${Math.max(8, Math.min(100, p))}%;background:${level(p) || C.cpu}"></span>`).join('')}</div>
    <div class="foot"><span>${cpu.cores} threads · ${(cpu.avgMhz / 1000).toFixed(1)} GHz</span><span>load <b class="num">${cpu.loadAvg[0]}</b></span></div>`;

  $('m-mem').innerHTML = `
    <div class="label"><span>Memory</span><span class="temp">${fmtBytes(mem.available)} free</span></div>
    <div class="value num">${mem.usedPct.toFixed(0)}<small>% · ${fmtBytes(mem.used)} of ${fmtBytes(mem.total)}</small></div>
    ${spark(history.map((p) => p.memPct), C.mem)}
    <div class="barrow"><span>Swap</span>${bar(mem.swapPct, level(mem.swapPct) || C.warn)}<span class="num">${fmtBytes(mem.swapUsed)}</span></div>
    <div class="foot"><span>cache <b>${fmtBytes(mem.cached + mem.buffers)}</b></span><span>tmpfs <b>${fmtBytes(mem.shared)}</b></span></div>`;

  if (gpu?.available) {
    const vram = gpu.memTotalMB ? (gpu.memUsedMB / gpu.memTotalMB) * 100 : 0;
    $('m-gpu').innerHTML = `
      <div class="label"><span>GPU</span><span class="temp">${gpu.tempC != null ? `${gpu.tempC}°C` : ''}</span></div>
      <div class="value num">${gpu.utilPct ?? 0}<small>% · ${Math.round(gpu.powerDrawW || 0)} W</small></div>
      ${spark(history.map((p) => p.gpuPct), C.gpu)}
      <div class="barrow"><span>VRAM</span>${bar(vram, C.gpu)}<span class="num">${(gpu.memUsedMB / 1024).toFixed(1)} / ${(gpu.memTotalMB / 1024).toFixed(0)} GB</span></div>
      <div class="foot"><span>${esc(gpu.name.replace('NVIDIA GeForce ', ''))}</span><span>fan <b>${gpu.fanPct ?? 0}%</b></span></div>`;
  } else {
    $('m-gpu').innerHTML = `<div class="label"><span>GPU</span></div><div class="value">N/A</div><div class="foot">No NVIDIA GPU detected</div>`;
  }

  const root = storage.filesystems.find((f) => f.mount === '/');
  const nvme = storage.filesystems.find((f) => f.mount === '/mnt/ubuntu-dev') || storage.filesystems.find((f) => f.mount !== '/' && f.filesystem.startsWith('/dev/nvme'));
  const fsRow = (name, f) => f ? `<div class="barrow"><span>${name}</span>${bar(f.usedPct, level(f.usedPct) || C.disk)}<span class="num">${fmtBytes(f.availBytes)} free</span></div>` : '';
  $('m-disk').innerHTML = `
    <div class="label"><span>Disk · SSD /</span><span class="temp">${processes.totalCount} procs</span></div>
    <div class="value num">${root ? root.usedPct.toFixed(0) : '–'}<small>% · ${root ? `${fmtBytes(root.usedBytes)} of ${fmtBytes(root.totalBytes)}` : ''}</small></div>
    <div style="display:flex;flex-direction:column;gap:10px;margin:8px 0 auto">
      ${fsRow('SSD /', root)}
      ${fsRow('NVMe', nvme)}
    </div>
    <div class="foot"><span>Net ↓ <b>${fmtRate(system.network.rxBytesPerSec)}</b> ↑ <b>${fmtRate(system.network.txBytesPerSec)}</b></span></div>
    <div class="foot"><span>Disk R <b>${fmtRate(system.diskIo.readBytesPerSec)}</b> W <b>${fmtRate(system.diskIo.writeBytesPerSec)}</b></span></div>`;
}

// Provider dot, using the instance's T3 accent colour when it has one.
function pdot(a) {
  const c = /^#[0-9a-f]{3,8}$/i.test(a.color || '') ? ` style="background:${a.color}"` : '';
  return `<span class="pdot p-${esc(a.provider)}"${c}></span>`;
}

function renderLimits(l) {
  if (!l?.accounts) return;
  $('limits-meta').textContent = l.refreshing ? 'Refreshing…' : l.updatedAt ? `updated ${new Date(l.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : 'waiting…';
  $('limits-grid').innerHTML = l.accounts.map((a) => {
    let tag = '<span class="tag">checking</span>';
    if (a.limitReached) tag = '<span class="tag bad">at limit</span>';
    else if (a.status === 'ok') tag = `<span class="tag ok">${esc(a.plan || 'ok')}</span>`;
    else if (a.stale && a.updatedAt) tag = '<span class="tag warn">cached</span>';
    else if (a.status === 'rate-limited') tag = '<span class="tag warn">stale</span>';
    else if (a.status === 'error') tag = '<span class="tag bad">error</span>';
    else if (a.status === 'untracked') tag = '<span class="tag">no limits</span>';
    if (a.status === 'untracked') {
      return `<div class="limit untracked">
      <div class="limit-top">${pdot(a)}<span class="name">${esc(a.label)}</span>${tag}</div>
      <div class="note muted">${esc(a.provider)} has no usage-limit API to read</div>
    </div>`;
    }
    return `<div class="limit ${a.limitReached ? 'capped' : ''}">
      <div class="limit-top">${pdot(a)}<span class="name">${esc(a.label)}</span>${a.subtitle ? `<span class="sub">${esc(a.subtitle)}</span>` : ''}${tag}</div>
      <div class="rings">${ring(a.sessionUsedPct, '5-hour', a.sessionResetsAt)}${ring(a.weeklyUsedPct, 'Weekly', a.weeklyResetsAt)}</div>
      ${a.note ? `<div class="note">${a.stale && a.updatedAt ? `Last good ${ago(new Date(a.updatedAt).toISOString())} · ` : ''}${esc(a.note)}</div>` : ''}
    </div>`;
  }).join('');
}

function renderRunners(rd) {
  if (!rd?.runners) return;
  const { runners, summary, alerts } = rd;
  $('runners-meta').textContent = `${summary.busy} busy · ${summary.total - summary.busy} idle · _work ${fmtBytes(summary.totalWorkBytes)}`;
  $('runners-alerts').innerHTML = alerts.map((a) => `<div class="banner ${a.severity === 'error' ? 'bad' : 'warn'}">${esc(a.message)}</div>`).join('');
  if (!runners.length) { $('runners-grid').innerHTML = '<div class="empty">No runners found</div>'; return; }
  $('runners-grid').innerHTML = runners.map((r) => {
    const state = !r.service.active ? 'down' : r.busy ? 'busy' : 'idle';
    let job = '<span class="muted">No jobs yet</span>';
    if (r.busy && r.currentJob) job = esc(r.currentJob);
    else if (r.lastJob) job = `${esc(r.lastJob.name)}`;
    const last = !r.busy && r.lastJob
      ? `<span class="${r.lastJob.result.toLowerCase() === 'succeeded' ? '' : 'fail'}">${esc(r.lastJob.result.toLowerCase())} ${ago(r.lastJob.finishedAt)}</span>`
      : '<span></span>';
    return `<div class="runner ${state}">
      <div class="r1"><b>${esc(r.name)}</b><span class="state">${state}</span></div>
      <div class="job" title="${esc(r.currentJob || r.lastJob?.name || '')}">${job}</div>
      <div class="meta">${last}<span>${fmtBytes(r.workBytes)}${r.service.nRestarts ? ` · <span class="fail">${r.service.nRestarts} restarts</span>` : ''}</span></div>
    </div>`;
  }).join('');
}

function renderT3(t3) {
  $('t3-meta').textContent = `${t3.service.active ? 'running' : t3.service.state} · ${fmtBytes(t3.service.memoryBytes)}`;
  const agents = t3.agents.length
    ? t3.agents.map((a) => `<div class="agent">
        <span class="who">${pdot(a)}${esc(a.account || a.provider)}</span>
        <span class="ws" title="${esc(a.workspace)}">${esc(a.workspace)}${a.model ? ` <span class="model">${esc(a.model)}</span>` : ''}</span>
        <span class="n num">${a.cpuPct.toFixed(0)}%</span>
        <span class="n num">${fmtBytes(a.rssBytes)}</span>
      </div>`).join('')
    : '<div class="empty">No agents running</div>';
  const wts = t3.worktrees.byProject.map((w) => `<span class="wt">${esc(w.project)}<b>${w.count}</b></span>`).join('');
  $('agents').innerHTML = agents + (wts ? `<div class="worktrees"><span class="wt">Worktrees<b>${t3.worktrees.total}</b></span>${wts}</div>` : '');
}

function renderProcs() {
  if (!snap) return;
  const list = (procMode === 'cpu' ? snap.processes.topCpu : snap.processes.topMem).slice(0, 6);
  $('procs').innerHTML = list.map((p) => `<div class="proc">
      <span class="pn" title="${esc(p.cmd)}">${esc(p.comm)}<span>${p.pid}</span></span>
      <span class="n num">${p.cpuPct.toFixed(1)}%</span>
      <span class="n num">${fmtBytes(p.rssBytes)}</span>
    </div>`).join('') || '<div class="empty">No data</div>';
}

function renderStorage(storage, docker) {
  $('storage-meta').textContent = storage.scanning ? 'scanning…' : '';
  const dirs = (storage.breakdown || []).filter((d) => d.bytes > 0).slice(0, 8);
  const max = Math.max(1, ...dirs.map((d) => d.bytes));
  $('dirs').innerHTML = dirs.length
    ? dirs.map((d) => `<div class="dir"><div class="dh"><span>${esc(d.label.replace(/\s*\(.*\)$/, ''))}</span><span class="num">${fmtBytes(d.bytes)}</span></div>${bar((d.bytes / max) * 100, d.category === 'cache' ? C.warn : C.gpu)}</div>`).join('')
    : '<div class="empty">Calculating directory sizes…</div>';

  if (!docker?.available) { $('docker').innerHTML = '<div class="docker-title">Docker unavailable</div>'; return; }
  const names = { Images: 'Images', Containers: 'Containers', 'Local Volumes': 'Volumes', 'Build Cache': 'Build cache' };
  $('docker').innerHTML = `<div class="docker-title">Docker · ${docker.running} running</div>` +
    (docker.df || []).map((r) => `<div class="dk"><div class="k">${esc(names[r.type] || r.type)}</div><div class="v">${esc(r.size)}</div><div class="s">${r.totalCount} · ${esc(String(r.reclaimable).replace(/\s*\(.*\)/, ''))} reclaimable</div></div>`).join('');
}

function renderChips(s) {
  const chip = (cls, label, val) => `<span class="chip ${cls}"><i></i>${label} <b>${val}</b></span>`;
  const out = [];
  const l = s.limits;
  if (l?.accounts) out.push(chip(l.limitedCount ? 'warn' : 'ok', 'AI', l.limitedCount ? `${l.limitedCount} capped` : 'ok'));
  const r = s.runners;
  if (r?.summary?.total) {
    const bad = r.alerts.some((a) => a.severity === 'error');
    out.push(chip(bad ? 'bad' : r.alerts.length ? 'warn' : 'ok', 'Runners', `${r.summary.busy}/${r.summary.total} busy`));
  }
  out.push(chip(s.t3.service.active ? 'ok' : 'bad', 'T3 Code', `${s.t3.agents.length} agents`));
  if (s.docker?.available) out.push(chip(s.docker.running ? 'ok' : '', 'Docker', `${s.docker.running} up`));
  $('status-chips').innerHTML = out.join('');
}

function render(s) {
  snap = s;
  const h = s.system.host;
  $('host-sub').textContent = `${h.hostname} · ${h.ips.map((i) => i.address).join(', ') || 'localhost'} · up ${fmtUptime(h.uptimeSec)}`;
  renderChips(s);
  renderHero(s);
  renderLimits(s.limits);
  renderRunners(s.runners);
  renderT3(s.t3);
  renderProcs();
  renderStorage(s.storage, s.docker);
}

/* ---------- actions ---------- */

for (const [id, mode] of [['tab-cpu', 'cpu'], ['tab-mem', 'mem']]) {
  $(id).addEventListener('click', () => {
    procMode = mode;
    $('tab-cpu').classList.toggle('active', mode === 'cpu');
    $('tab-mem').classList.toggle('active', mode === 'mem');
    renderProcs();
  });
}

async function cleanup(dry) {
  const banner = $('cleanup-banner');
  const btns = [$('btn-dry-cleanup'), $('btn-run-cleanup')];
  btns.forEach((b) => (b.disabled = true));
  banner.className = 'banner';
  banner.textContent = dry ? 'Checking what can be cleaned…' : 'Cleaning…';
  try {
    const res = await fetch(`/api/storage/cleanup${dry ? '?dry=1' : ''}`, { method: 'POST' });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || 'Cleanup failed');
    const r = data.result;
    banner.textContent = r.dryRun ? `Would free ${r.freedMB} MB from ${r.actionCount} items.` : `Freed ${r.freedMB} MB from ${r.actionCount} items.`;
  } catch (err) {
    banner.className = 'banner bad';
    banner.textContent = err.message;
  } finally {
    btns.forEach((b) => (b.disabled = false));
  }
}
$('btn-dry-cleanup').addEventListener('click', () => cleanup(true));
$('btn-run-cleanup').addEventListener('click', () => cleanup(false));
$('btn-refresh-storage').addEventListener('click', async (e) => {
  e.target.disabled = true;
  try { await fetch('/api/storage/refresh', { method: 'POST' }); } finally { e.target.disabled = false; }
});
$('btn-refresh-limits').addEventListener('click', async (e) => {
  const b = e.target;
  b.disabled = true;
  try {
    const data = await (await fetch('/api/limits/refresh', { method: 'POST' })).json();
    if (data.ok && data.limits) renderLimits(data.limits);
  } finally { b.disabled = false; }
});

/* ---------- data ---------- */

async function fetchOnce() {
  try {
    const res = await fetch('/api/stats', { cache: 'no-store' });
    if (!res.ok) return;
    const { snapshot, history: hist } = await res.json();
    if (hist && !history.length) history = hist;
    if (snapshot) render(snapshot);
  } catch {}
}

let stream = null;

// An expired Cloudflare Access session answers with a redirect to its login.
async function checkSignIn() {
  try {
    const res = await fetch('/api/health', { cache: 'no-store', redirect: 'manual' });
    $('btn-reauth').classList.toggle('hidden', res.type !== 'opaqueredirect');
  } catch {}
}
$('btn-reauth').addEventListener('click', () => location.reload());

function connect() {
  fetchOnce();
  stream?.close();
  const es = (stream = new EventSource('/api/stream'));
  es.addEventListener('open', () => { $('live').classList.remove('off'); $('live-text').textContent = 'Live'; $('btn-reauth').classList.add('hidden'); });
  es.addEventListener('init', (ev) => { const d = JSON.parse(ev.data); history = d.history || []; render(d.snapshot); });
  es.addEventListener('tick', (ev) => {
    const d = JSON.parse(ev.data);
    history.push(d.point);
    if (history.length > 90) history.shift();
    render(d.snapshot);
  });
  es.addEventListener('error', () => { $('live').classList.add('off'); $('live-text').textContent = 'Reconnecting'; checkSignIn(); });
}

connect();

// iOS suspends background apps and their streams; start again on return.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { stream?.close(); stream = null; }
  else if (!stream) { history = []; connect(); }
});
