const $ = (id) => document.getElementById(id);

let history = [];
let snap = null;
let revs = { limits: -1, runners: -1, t3: -1, processes: -1, storage: -1, docker: -1 };
const renderedRevs = { limits: -2, runners: -2, t3: -2, processes: -2, storage: -2, docker: -2 };
let lastTimeBucket = -1;
let lastHostSub = '';
let lastChipsKey = '';
let procMode = 'cpu';
let rafPending = false;

const C = { cpu: '#4cc9f0', mem: '#3ddc97', gpu: '#a78bfa', disk: '#f59e0b', ok: '#3ddc97', warn: '#f5b942', bad: '#ff6b6b' };

const esc = (s) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function setText(el, val) {
  if (el && el.textContent !== val) el.textContent = val;
}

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

const bar = (pct, color) => `<div class="bar"><span style="width:${Math.min(100, Math.max(0, pct)).toFixed(1)}%;background:${color}"></span></div>`;

function sparkShell(color) {
  const id = `g${color.slice(1)}`;
  return `<svg class="spark" viewBox="0 0 300 64" preserveAspectRatio="none">
    <defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${color}" stop-opacity=".35"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></linearGradient></defs>
    <polygon points="" fill="url(#${id})"/>
    <polyline points="" fill="none" stroke="${color}" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round"/>
  </svg>`;
}

function updateSpark(poly, area, key, max = 100) {
  const n = history.length;
  if (n < 2) return;
  const w = 300, h = 64;
  let pts = '';
  const denom = n - 1;
  for (let i = 0; i < n; i++) {
    const v = history[i][key] || 0;
    const clamped = v > max ? max : v < 0 ? 0 : v;
    const x = ((i / denom) * w).toFixed(1);
    const y = (h - 2 - (clamped / max) * (h - 6)).toFixed(1);
    pts += i === 0 ? `${x},${y}` : ` ${x},${y}`;
  }
  poly.setAttribute('points', pts);
  area.setAttribute('points', `0,${h} ${pts} ${w},${h}`);
}

function updateBarSpan(span, pct, color) {
  const clamped = Math.min(100, Math.max(0, pct || 0));
  const scale = (clamped / 100).toFixed(3);
  if (span.dataset.s !== scale) {
    span.dataset.s = scale;
    span.style.transform = `scaleX(${scale})`;
  }
  if (span.dataset.c !== color) {
    span.dataset.c = color;
    span.style.background = color;
  }
}

function ring(pct, label, resetIso) {
  const r = 42, c = 2 * Math.PI * r;
  const v = pct == null ? 0 : Math.min(100, Math.max(0, pct));
  const col = pct == null ? '#3a4152' : level(pct) || C.ok;
  return `<div class="ring">
    <svg viewBox="0 0 100 100">
      <circle cx="50" cy="50" r="${r}" fill="none" stroke="#232a38" stroke-width="11"/>
      <circle cx="50" cy="50" r="${r}" fill="none" stroke="${col}" stroke-width="11" stroke-linecap="round"
        stroke-dasharray="${c.toFixed(1)}" stroke-dashoffset="${(c * (1 - v / 100)).toFixed(1)}" transform="rotate(-90 50 50)"/>
      <text x="50" y="50" text-anchor="middle" dominant-baseline="central" fill="#e8ebf2" font-size="${v >= 100 ? 22 : 26}" font-weight="700">${pct == null ? '–' : `${Math.round(pct)}%`}</text>
    </svg>
    <div class="rt"><span class="rl">${label}</span><span class="rr">${esc(resetIn(resetIso) || '—')}</span></div>
  </div>`;
}

/* ---------- Persistent hero DOM (mounted once, updated in-place) ---------- */

let heroMounted = null;

function mountHero(coreCount, gpuAvailable, hasNvme) {
  const cpuCard = $('m-cpu');
  cpuCard.innerHTML = `
    <div class="label"><span>CPU</span><span class="temp" data-r="temp"></span></div>
    <div class="value num"><span data-r="val">0</span><small>%</small><small class="num" data-r="watts"></small></div>
    ${sparkShell(C.cpu)}
    <div class="cores" data-r="cores"></div>
    <div class="foot"><span data-r="info"></span><span>load <b class="num" data-r="load"></b></span></div>`;
  const coresWrap = cpuCard.querySelector('[data-r="cores"]');
  coresWrap.style.gridTemplateColumns = `repeat(${Math.max(1, coreCount)}, 1fr)`;
  const coreSpans = [];
  for (let i = 0; i < coreCount; i++) {
    const sp = document.createElement('span');
    sp.className = 'core-bar';
    coresWrap.appendChild(sp);
    coreSpans.push(sp);
  }

  const memCard = $('m-mem');
  memCard.innerHTML = `
    <div class="label"><span>Memory</span><span class="temp" data-r="free"></span></div>
    <div class="value num"><span data-r="val">0</span><small data-r="sub"></small></div>
    ${sparkShell(C.mem)}
    <div class="barrow"><span>Swap</span><div class="bar"><span class="bar-fill" data-r="swapBar"></span></div><span class="num" data-r="swapVal"></span></div>
    <div class="foot"><span>cache <b data-r="cache"></b></span><span>tmpfs <b data-r="tmpfs"></b></span></div>`;

  const gpuCard = $('m-gpu');
  let gpuRefs = { available: gpuAvailable };
  if (gpuAvailable) {
    gpuCard.innerHTML = `
      <div class="label"><span>GPU</span><span class="temp" data-r="temp"></span></div>
      <div class="value num"><span data-r="val">0</span><small data-r="pwr"></small></div>
      ${sparkShell(C.gpu)}
      <div class="barrow"><span>VRAM</span><div class="bar"><span class="bar-fill" data-r="vramBar"></span></div><span class="num" data-r="vramVal"></span></div>
      <div class="foot"><span data-r="name"></span><span>fan <b data-r="fan"></b></span></div>`;
    gpuRefs = {
      available: true,
      temp: gpuCard.querySelector('[data-r="temp"]'),
      val: gpuCard.querySelector('[data-r="val"]'),
      pwr: gpuCard.querySelector('[data-r="pwr"]'),
      poly: gpuCard.querySelector('polyline'),
      area: gpuCard.querySelector('polygon'),
      vramBar: gpuCard.querySelector('[data-r="vramBar"]'),
      vramVal: gpuCard.querySelector('[data-r="vramVal"]'),
      name: gpuCard.querySelector('[data-r="name"]'),
      fan: gpuCard.querySelector('[data-r="fan"]'),
    };
  } else {
    gpuCard.innerHTML = `<div class="label"><span>GPU</span></div><div class="value">N/A</div><div class="foot">No NVIDIA GPU detected</div>`;
  }

  const diskCard = $('m-disk');
  diskCard.innerHTML = `
    <div class="label"><span>Disk · SSD /</span><span class="temp" data-r="procs"></span></div>
    <div class="value num"><span data-r="val">–</span><small data-r="sub"></small></div>
    <div style="display:flex;flex-direction:column;gap:10px;margin:8px 0 auto">
      <div class="barrow"><span>SSD /</span><div class="bar"><span class="bar-fill" data-r="rootBar"></span></div><span class="num" data-r="rootFree"></span></div>
      ${hasNvme ? `<div class="barrow"><span>NVMe</span><div class="bar"><span class="bar-fill" data-r="nvmeBar"></span></div><span class="num" data-r="nvmeFree"></span></div>` : ''}
    </div>
    <div class="foot"><span>Net ↓ <b data-r="rx"></b> ↑ <b data-r="tx"></b></span></div>
    <div class="foot"><span>Disk R <b data-r="dr"></b> W <b data-r="dw"></b></span></div>`;

  heroMounted = {
    coreCount,
    gpuAvailable,
    hasNvme,
    cpu: {
      watts: cpuCard.querySelector('[data-r="watts"]'),
      temp: cpuCard.querySelector('[data-r="temp"]'),
      val: cpuCard.querySelector('[data-r="val"]'),
      poly: cpuCard.querySelector('polyline'),
      area: cpuCard.querySelector('polygon'),
      cores: coreSpans,
      info: cpuCard.querySelector('[data-r="info"]'),
      load: cpuCard.querySelector('[data-r="load"]'),
    },
    mem: {
      free: memCard.querySelector('[data-r="free"]'),
      val: memCard.querySelector('[data-r="val"]'),
      sub: memCard.querySelector('[data-r="sub"]'),
      poly: memCard.querySelector('polyline'),
      area: memCard.querySelector('polygon'),
      swapBar: memCard.querySelector('[data-r="swapBar"]'),
      swapVal: memCard.querySelector('[data-r="swapVal"]'),
      cache: memCard.querySelector('[data-r="cache"]'),
      tmpfs: memCard.querySelector('[data-r="tmpfs"]'),
    },
    gpu: gpuRefs,
    disk: {
      procs: diskCard.querySelector('[data-r="procs"]'),
      val: diskCard.querySelector('[data-r="val"]'),
      sub: diskCard.querySelector('[data-r="sub"]'),
      rootBar: diskCard.querySelector('[data-r="rootBar"]'),
      rootFree: diskCard.querySelector('[data-r="rootFree"]'),
      nvmeBar: diskCard.querySelector('[data-r="nvmeBar"]'),
      nvmeFree: diskCard.querySelector('[data-r="nvmeFree"]'),
      rx: diskCard.querySelector('[data-r="rx"]'),
      tx: diskCard.querySelector('[data-r="tx"]'),
      dr: diskCard.querySelector('[data-r="dr"]'),
      dw: diskCard.querySelector('[data-r="dw"]'),
    },
  };
}

function renderHero(s) {
  const { system, hardware, storage, processes } = s;
  const cpu = system.cpu, mem = system.memory, gpu = hardware.gpu;
  const root = storage.filesystems.find((f) => f.mount === '/');
  const nvme = storage.filesystems.find((f) => f.mount !== '/' && f.filesystem.startsWith('/dev/') && !f.mount.startsWith('/boot'));
  const gpuAvail = Boolean(gpu?.available);
  const coreCount = cpu.perCorePct.length;
  const hasNvme = Boolean(nvme);

  if (
    !heroMounted ||
    heroMounted.coreCount !== coreCount ||
    heroMounted.gpuAvailable !== gpuAvail ||
    heroMounted.hasNvme !== hasNvme
  ) {
    mountHero(coreCount, gpuAvail, hasNvme);
  }

  const h = heroMounted;
  const temp = (hardware.sensors.find((x) => x.chip === 'CPU' && x.label === 'Tctl') || hardware.sensors.find((x) => x.chip === 'CPU'))?.tempC;

  // CPU in-place update
  setText(h.cpu.temp, temp != null ? `${temp}°C` : '');
  setText(h.cpu.val, cpu.usagePct.toFixed(0));
  setText(h.cpu.watts, hardware.power?.watts != null ? ` · ${Math.round(hardware.power.watts)} W` : '');
  updateSpark(h.cpu.poly, h.cpu.area, 'cpuPct');
  for (let i = 0; i < coreCount; i++) {
    const p = cpu.perCorePct[i] || 0;
    const sp = h.cpu.cores[i];
    const scale = (Math.max(8, Math.min(100, p)) / 100).toFixed(3);
    if (sp.dataset.s !== scale) {
      sp.dataset.s = scale;
      sp.style.transform = `scaleY(${scale})`;
      sp.title = `Thread ${p}%`;
    }
    const col = level(p) || C.cpu;
    if (sp.dataset.c !== col) {
      sp.dataset.c = col;
      sp.style.background = col;
    }
  }
  setText(h.cpu.info, `${cpu.cores} threads · ${(cpu.avgMhz / 1000).toFixed(1)} GHz`);
  setText(h.cpu.load, String(cpu.loadAvg[0]));

  // Memory in-place update
  setText(h.mem.free, `${fmtBytes(mem.available)} free`);
  setText(h.mem.val, mem.usedPct.toFixed(0));
  setText(h.mem.sub, `% · ${fmtBytes(mem.used)} of ${fmtBytes(mem.total)}`);
  updateSpark(h.mem.poly, h.mem.area, 'memPct');
  updateBarSpan(h.mem.swapBar, mem.swapPct, level(mem.swapPct) || C.warn);
  setText(h.mem.swapVal, fmtBytes(mem.swapUsed));
  setText(h.mem.cache, fmtBytes(mem.cached + mem.buffers));
  setText(h.mem.tmpfs, fmtBytes(mem.shared));

  // GPU in-place update
  if (gpuAvail) {
    const vram = gpu.memTotalMB ? (gpu.memUsedMB / gpu.memTotalMB) * 100 : 0;
    setText(h.gpu.temp, gpu.tempC != null ? `${gpu.tempC}°C` : '');
    setText(h.gpu.val, String(gpu.utilPct ?? 0));
    setText(h.gpu.pwr, `% · ${Math.round(gpu.powerDrawW || 0)} W`);
    updateSpark(h.gpu.poly, h.gpu.area, 'gpuPct');
    updateBarSpan(h.gpu.vramBar, vram, C.gpu);
    setText(h.gpu.vramVal, `${(gpu.memUsedMB / 1024).toFixed(1)} / ${(gpu.memTotalMB / 1024).toFixed(0)} GB`);
    setText(h.gpu.name, gpu.name.replace('NVIDIA GeForce ', ''));
    setText(h.gpu.fan, `${gpu.fanPct ?? 0}%`);
  }

  // Disk & I/O in-place update
  setText(h.disk.procs, `${processes.totalCount} procs`);
  setText(h.disk.val, root ? root.usedPct.toFixed(0) : '–');
  setText(h.disk.sub, root ? `% · ${fmtBytes(root.usedBytes)} of ${fmtBytes(root.totalBytes)}` : '');
  if (root) {
    updateBarSpan(h.disk.rootBar, root.usedPct, level(root.usedPct) || C.disk);
    setText(h.disk.rootFree, `${fmtBytes(root.availBytes)} free`);
  }
  if (nvme && h.disk.nvmeBar) {
    updateBarSpan(h.disk.nvmeBar, nvme.usedPct, level(nvme.usedPct) || C.disk);
    setText(h.disk.nvmeFree, `${fmtBytes(nvme.availBytes)} free`);
  }
  setText(h.disk.rx, fmtRate(system.network.rxBytesPerSec));
  setText(h.disk.tx, fmtRate(system.network.txBytesPerSec));
  setText(h.disk.dr, fmtRate(system.diskIo.readBytesPerSec));
  setText(h.disk.dw, fmtRate(system.diskIo.writeBytesPerSec));
}

/* ---------- Revision-gated sections (skipped completely when unchanged) ---------- */

// Provider dot, using the instance's T3 accent colour when it has one.
function pdot(a) {
  const c = /^#[0-9a-f]{3,8}$/i.test(a.color || '') ? ` style="background:${a.color}"` : '';
  return `<span class="pdot p-${esc(a.provider)}"${c}></span>`;
}

function miniBar(pct, label, short) {
  const ok = Number.isFinite(pct);
  const v = ok ? Math.max(0, Math.min(100, pct)) : 0;
  const c = v >= 90 ? 'var(--bad)' : v >= 70 ? 'var(--warn)' : 'var(--ok)';
  return `<span class="mb" title="${esc(label)}"><em>${short}</em><span class="bar"><span style="width:${v}%;background:${c}"></span></span><b class="num">${ok ? `${Math.round(v)}%` : '–'}</b></span>`;
}

// One-line account summary for the Overview tab.
function compactLimit(a) {
  const name = `${pdot(a)}<span class="name">${esc(a.label)}</span>`;
  if (a.status === 'untracked') return `<div class="cl untracked">${name}<span class="cl-note">no limits</span></div>`;
  if (a.status === 'error' || (!a.updatedAt && a.note && !Number.isFinite(a.weeklyUsedPct) && !Number.isFinite(a.sessionUsedPct))) {
    return `<div class="cl err" title="${esc(a.note || '')}">${name}<span class="cl-note bad">${a.status === 'error' ? 'error' : 'unavailable'}</span></div>`;
  }
  return `<div class="cl ${a.limitReached ? 'capped' : ''}">${name}${miniBar(a.sessionUsedPct, a.sessionLabel || '5-hour', '5h')}${miniBar(a.weeklyUsedPct, a.weeklyLabel || 'Weekly', 'wk')}</div>`;
}

function renderLimits(l, force = false) {
  if (!l?.accounts) return;
  if (!force && renderedRevs.limits === revs.limits) return;
  renderedRevs.limits = revs.limits;

  setText($('limits-meta'), l.refreshing ? 'Refreshing…' : l.updatedAt ? `updated ${new Date(l.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : 'waiting…');
  $('limits-compact').innerHTML = l.accounts.map(compactLimit).join('');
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
      <div class="rings">${ring(a.sessionUsedPct, a.sessionLabel || '5-hour', a.sessionResetsAt)}${ring(a.weeklyUsedPct, a.weeklyLabel || 'Weekly', a.weeklyResetsAt)}</div>
      ${a.note ? `<div class="note">${a.stale && a.updatedAt ? `Last good ${ago(new Date(a.updatedAt).toISOString())} · ` : ''}${esc(a.note)}</div>` : ''}
    </div>`;
  }).join('');
}

function renderRunners(rd, force = false) {
  if (!rd?.runners) return;
  if (!force && renderedRevs.runners === revs.runners) return;
  renderedRevs.runners = revs.runners;

  const { runners, summary, alerts } = rd;
  setText($('runners-meta'), `${summary.busy} busy · ${summary.total - summary.busy} idle · _work ${fmtBytes(summary.totalWorkBytes)}`);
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

const HEALTH_LABEL = { cpu: 'High CPU', rss: 'High memory', procs: 'Process pile-up' };
function healthBadge(a) {
  const issues = a.health?.issues;
  if (!issues?.length) return '';
  return ` <span class="badge-health" title="${esc(issues.map((i) => i.detail).join('; '))}">${issues.map((i) => HEALTH_LABEL[i.kind]).join(' · ')}</span>`;
}

function renderT3(t3, force = false) {
  if (!force && renderedRevs.t3 === revs.t3) return;
  renderedRevs.t3 = revs.t3;

  setText($('t3-meta'), `${t3.service.active ? 'running' : t3.service.state} · ${fmtBytes(t3.service.memoryBytes)}`);
  const agents = t3.agents.length
    ? t3.agents.map((a) => `<div class="agent">
        <span class="who">${pdot(a)}${esc(a.account || a.provider)}${healthBadge(a)}</span>
        <span class="ws" title="${esc(a.workspace)}">${esc(a.workspace)}${a.model ? ` <span class="model">${esc(a.model)}</span>` : ''}</span>
        <span class="n num">${a.cpuPct.toFixed(0)}%</span>
        <span class="n num">${fmtBytes(a.rssBytes)}</span>
      </div>`).join('')
    : '<div class="empty">No agents running</div>';
  const stuck = (t3.health?.stuck || []).map((r) => `<div class="health-row"><span class="badge-health" title="No T3 activity for ${r.idleMin} minutes">Stuck ${r.idleMin}m</span> ${esc([r.project, r.title].filter(Boolean).join(' · '))}</div>`).join('');
  $('agents').innerHTML = stuck + agents;
}

function renderProcs(force = false) {
  if (!snap) return;
  if (!force && renderedRevs.processes === revs.processes) return;
  renderedRevs.processes = revs.processes;

  const list = (procMode === 'cpu' ? snap.processes.topCpu : snap.processes.topMem).slice(0, 6);
  $('procs').innerHTML = list.map((p) => `<div class="proc">
      <span class="pn" title="${esc(p.cmd)}">${esc(p.comm)}<span>${p.pid}</span></span>
      <span class="n num">${p.cpuPct.toFixed(1)}%</span>
      <span class="n num">${fmtBytes(p.rssBytes)}</span>
    </div>`).join('') || '<div class="empty">No data</div>';
}

function renderSmart(sm) {
  const el = $('smart');
  if (!sm || sm.state === 'pending') { el.innerHTML = ''; return; }
  if (sm.state !== 'ok') { el.innerHTML = `<div class="docker-title">Drive health</div><div class="empty">${esc(sm.hint || 'Unavailable')}</div>`; return; }
  const rate = (d) => (d.writeBytesPerDay == null ? '' : ` · ${fmtBytes(d.writeBytesPerDay)}/day`);
  el.innerHTML = '<div class="docker-title">Drive health</div>' + sm.drives.map((d) => {
    const wear = d.percentUsed;
    const bad = d.passed === false || d.criticalWarning > 0 || d.errorsIncreased > 0;
    const errs = d.kind === 'nvme' ? `${d.mediaErrors ?? 0} media errors` : `${d.reallocated ?? 0} reallocated`;
    return `<div class="dir"><div class="dh"><span>${esc(d.model || d.device)}</span><span class="num">${bad ? 'Attention' : wear == null ? 'OK' : `${wear}% worn`}</span></div>${wear == null ? '' : bar(wear, bad ? C.bad : level(wear) || C.gpu)}<div class="s muted">${d.availableSpare == null ? '' : `${d.availableSpare}% spare · `}${d.bytesWritten == null ? '' : `${fmtBytes(d.bytesWritten)} written${rate(d)} · `}${d.powerOnHours ?? '?'} h · ${esc(errs)}</div></div>`;
  }).join('');
}

function renderStorage(storage, docker, force = false) {
  const storageChanged = force || renderedRevs.storage !== revs.storage;
  const dockerChanged = force || renderedRevs.docker !== revs.docker;

  if (storageChanged) {
    renderedRevs.storage = revs.storage;
    setText($('storage-meta'), storage.scanning ? 'scanning…' : '');
    renderSmart(storage.smart);
    const dirs = (storage.breakdown || []).filter((d) => d.bytes > 0).slice(0, 8);
    const max = Math.max(1, ...dirs.map((d) => d.bytes));
    $('dirs').innerHTML = dirs.length
      ? dirs.map((d) => `<div class="dir"><div class="dh"><span>${esc(d.label.replace(/\s*\(.*\)$/, ''))}</span><span class="num">${fmtBytes(d.bytes)}</span></div>${bar((d.bytes / max) * 100, d.category === 'cache' ? C.warn : C.gpu)}</div>`).join('')
      : '<div class="empty">Calculating directory sizes…</div>';
  }

  if (dockerChanged) {
    renderedRevs.docker = revs.docker;
    if (!docker?.available) { $('docker').innerHTML = '<div class="docker-title">Docker unavailable</div>'; return; }
    const names = { Images: 'Images', Containers: 'Containers', 'Local Volumes': 'Volumes', 'Build Cache': 'Build cache' };
    $('docker').innerHTML = `<div class="docker-title">Docker · ${docker.running} running</div>` +
      (docker.df || []).map((r) => `<div class="dk"><div class="k">${esc(names[r.type] || r.type)}</div><div class="v">${esc(r.size)}</div><div class="s">${r.totalCount} · ${esc(String(r.reclaimable).replace(/\s*\(.*\)/, ''))} reclaimable</div></div>`).join('');
  }
}

function renderChips(s) {
  const l = s.limits;
  const r = s.runners;
  const badRunner = Boolean(r?.alerts?.some((a) => a.severity === 'error'));
  const key = `${l?.limitedCount ?? 'x'}|${r?.summary?.busy ?? 'x'}/${r?.summary?.total ?? 'x'}:${badRunner}:${r?.alerts?.length ?? 0}|${s.t3.service.active}:${s.t3.agents.length}|${s.docker?.available}:${s.docker?.running}`;
  if (key === lastChipsKey) return;
  lastChipsKey = key;

  const chip = (cls, label, val, to) => `<a class="chip ${cls}" href="#${to}" data-goto="${to}"><i></i>${label} <b>${val}</b></a>`;
  const out = [];
  if (l?.accounts) out.push(chip(l.limitedCount ? 'warn' : 'ok', 'AI', l.limitedCount ? `${l.limitedCount} capped` : 'ok', 'ai'));
  if (r?.summary?.total) {
    out.push(chip(badRunner ? 'bad' : r.alerts.length ? 'warn' : 'ok', 'Runners', `${r.summary.busy}/${r.summary.total} busy`, 'machine'));
  }
  out.push(chip(s.t3.service.active ? 'ok' : 'bad', 'T3 Code', `${s.t3.agents.length} agents`, 'agents'));
  if (s.docker?.available) out.push(chip(s.docker.running ? 'ok' : '', 'Docker', `${s.docker.running} up`, 'storage'));
  $('status-chips').innerHTML = out.join('');
}

function renderNow() {
  rafPending = false;
  if (!snap) return;
  const s = snap;
  const h = s.system.host;
  const hostSub = `${h.hostname} · ${h.ips.map((i) => i.address).join(', ') || 'localhost'} · up ${fmtUptime(h.uptimeSec)}`;
  if (hostSub !== lastHostSub) {
    lastHostSub = hostSub;
    $('host-sub').textContent = hostSub;
  }

  // Refresh relative timestamps ("resets in 2h", "4m ago") once every 30s without rebuilding every 2s
  const timeBucket = Math.floor(Date.now() / 30_000);
  const timeTick = timeBucket !== lastTimeBucket;
  lastTimeBucket = timeBucket;

  renderChips(s);
  renderHero(s);
  renderLimits(s.limits, timeTick);
  renderRunners(s.runners, timeTick);
  renderT3(s.t3);
  renderProcs();
  renderStorage(s.storage, s.docker);
}

function scheduleRender() {
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(renderNow);
}

function applyFullState(snapshot, hist, nextRevs) {
  snap = snapshot;
  if (hist) history = hist;
  if (nextRevs) {
    revs = { ...revs, ...nextRevs };
  } else {
    for (const k of Object.keys(revs)) revs[k] += 1;
  }
  for (const k of Object.keys(renderedRevs)) renderedRevs[k] = -2;
  scheduleRender();
}

function applyDeltaTick(d) {
  if (d.point) {
    history.push(d.point);
    if (history.length > 90) history.shift();
  }
  if (d.snapshot) {
    // Backwards-compatible full tick fallback
    applyFullState(d.snapshot, null, d.revs);
    return;
  }
  if (!snap) return;
  const nextStorage = d.storage || d.filesystems
    ? {
        ...snap.storage,
        ...(d.storage || {}),
        ...(d.filesystems ? { filesystems: d.filesystems } : {}),
      }
    : snap.storage;
  snap = {
    ...snap,
    ts: d.ts,
    system: d.system || snap.system,
    hardware: d.hardware || snap.hardware,
    limits: d.limits ?? snap.limits,
    runners: d.runners ?? snap.runners,
    t3: d.t3 ?? snap.t3,
    processes: d.processes ?? snap.processes,
    storage: nextStorage,
    docker: d.docker ?? snap.docker,
  };
  if (d.revs) revs = { ...revs, ...d.revs };
  scheduleRender();
}

/* ---------- actions ---------- */

for (const [id, mode] of [['tab-cpu', 'cpu'], ['tab-mem', 'mem']]) {
  $(id).addEventListener('click', () => {
    procMode = mode;
    $('tab-cpu').classList.toggle('active', mode === 'cpu');
    $('tab-mem').classList.toggle('active', mode === 'mem');
    renderProcs(true);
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
    if (data.ok && data.limits) {
      if (snap) snap.limits = data.limits;
      revs.limits += 1;
      renderLimits(data.limits, true);
    }
  } finally { b.disabled = false; }
});

/* ---------- data ---------- */

async function fetchOnce() {
  try {
    const res = await fetch('/api/stats', { cache: 'no-store' });
    if (!res.ok) return;
    const { snapshot, history: hist, revs: nextRevs } = await res.json();
    if (snapshot) applyFullState(snapshot, hist, nextRevs);
  } catch {}
}

let stream = null;
let initFallbackTimer = null;

// An expired Cloudflare Access session answers with a redirect to its login.
async function checkSignIn() {
  try {
    const res = await fetch('/api/health', { cache: 'no-store', redirect: 'manual' });
    $('btn-reauth').classList.toggle('hidden', res.type !== 'opaqueredirect');
  } catch {}
}
$('btn-reauth').addEventListener('click', () => location.reload());

function connect() {
  stream?.close();
  if (initFallbackTimer) clearTimeout(initFallbackTimer);

  // SSE delivers `init` immediately — only fall back to /api/stats if init is delayed
  let gotInit = false;
  initFallbackTimer = setTimeout(() => {
    if (!gotInit && !snap) fetchOnce();
  }, 1500);

  const es = (stream = new EventSource('/api/stream'));
  es.addEventListener('open', () => {
    $('live').classList.remove('off');
    setText($('live-text'), 'Live');
    $('btn-reauth').classList.add('hidden');
  });
  es.addEventListener('init', (ev) => {
    gotInit = true;
    clearTimeout(initFallbackTimer);
    const d = JSON.parse(ev.data);
    applyFullState(d.snapshot, d.history || [], d.revs);
  });
  es.addEventListener('tick', (ev) => {
    applyDeltaTick(JSON.parse(ev.data));
  });
  es.addEventListener('alerts', (ev) => {
    try {
      window.dispatchEvent(new CustomEvent('apm:alerts', { detail: JSON.parse(ev.data) }));
    } catch {}
  });
  es.addEventListener('error', () => {
    $('live').classList.add('off');
    setText($('live-text'), 'Reconnecting');
    checkSignIn();
  });
}

connect();

// iOS suspends background apps and their streams; start again on return.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    clearTimeout(initFallbackTimer);
    stream?.close();
    stream = null;
  } else if (!stream) {
    history = [];
    connect();
  }
});
