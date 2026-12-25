// Agent PC Monitor — Core telemetry engine, SSE stream, views & interactive inspectors.
import { actionsEnabled, confirmDialog, invokeAction, onActionsReady, restartRunner, stopProcess, toast } from './actions.js';
import { bindSparkHover, sparkShell, updateSpark } from './charts.js';
import {
  accountHeadroom, accountMaxUsed, ago, barHtml, C, cappedReset, esc, fmtBytes, fmtClock,
  fmtEta, fmtTemp, fmtTempPrecise, fmtUptime, icon, isLimitErr, levelColor, limitErrLabel,
  opens, pdot, press, resetIn, setHtml, setText, shortModel, shortWorkspace, tempSev,
} from './fmt.js';
import { getForecasts } from './forecast.js';
import { getPrefs, OVERVIEW_WIDGETS, setPref, subscribePrefs, toggleHideAccount, togglePinAccount } from './prefs.js';
import { applyFleetDelta, attentionList, combinedAttention, fleetAttention, navMeta, normalizePCs, renderScopeView, scopedPCs, scopedRunners } from './pcs.js';
import { configurePCs, getActiveTab, getScope, isMulti, selectScope, setSubSeverity } from './tabs.js';

const $ = (id) => document.getElementById(id);

let history = [];
let snap = null;
let pcs = [];
let revs = { limits: -1, runners: -1, t3: -1, processes: -1, storage: -1, docker: -1 };
const renderedRevs = { limits: -2, runners: -2, t3: -2, processes: -2, storage: -2, docker: -2 };
let lastTimeBucket = -1;
let lastHostKey = '';
let lastAttentionKey = '';
let lastNavMetaKey = '';
let rafPending = false;
let paused = false;
let streamStatus = 'connecting'; // 'live' | 'off' | 'connecting'

// Interactive view filters
let ovLimitsFilter = 'all'; // 'all' | 'ready'
let aiQuery = '';
let aiProvider = 'all';
let aiSort = 'headroom'; // 'headroom' | 'pressure' | 'reset' | 'name'
let runnersFilter = 'all'; // 'all' | 'busy' | 'issues'
let procMode = 'cpu'; // 'cpu' | 'mem'
let procQuery = '';
let expandedProcPid = null;
let dirCategory = 'all';

export function getSnapshot() {
  return snap;
}

export function isPaused() {
  return paused;
}

export function togglePause() {
  paused = !paused;
  updateLiveIndicator();
  toast(paused ? 'Live updates paused' : 'Live updates resumed');
  if (!paused) {
    for (const k of Object.keys(renderedRevs)) renderedRevs[k] = -2;
    scheduleRender();
  }
}

function updateLiveIndicator() {
  const btn = $('btn-live');
  const txt = $('live-text');
  const hint = $('live-action');
  setText($('more-live-text'), paused ? 'Resume live updates' : 'Pause live updates');
  // The bar says so whenever the numbers on screen are not live.
  document.body.dataset.stream = paused ? 'paused' : streamStatus;
  if (!btn) return;
  btn.classList.toggle('paused', paused);
  btn.classList.toggle('off', !paused && streamStatus === 'off');
  if (paused) {
    setText(txt, 'Paused');
    setText(hint, 'Resume');
  } else if (streamStatus === 'live') {
    setText(txt, 'Live');
    setText(hint, 'Pause');
  } else if (streamStatus === 'off') {
    setText(txt, 'Reconnecting');
    setText(hint, '');
  } else {
    setText(txt, 'Connecting');
    setText(hint, '');
  }
}

/* ---------- Overview Widget Layout (Customisable) ---------- */

const WIDGET_COL = Object.fromEntries(OVERVIEW_WIDGETS.map((w) => [w.id, w.col]));

export function applyOverviewLayout() {
  const prefs = getPrefs();
  const mainCol = $('ov-col-main');
  const sideCol = $('ov-col-side');
  const pool = $('ov-pool');
  const grid = $('ov-grid');
  if (!mainCol || !sideCol || !pool) return;

  // Move all widgets back to pool briefly or reorder in place
  let mainCount = 0;
  let sideCount = 0;
  for (const item of prefs.widgets) {
    const el = document.getElementById(`w-${item.id}`);
    if (!el) continue;
    if (item.visible) {
      const col = WIDGET_COL[item.id] === 'main' ? mainCol : sideCol;
      col.appendChild(el);
      if (col === mainCol) mainCount += 1;
      else sideCount += 1;
    } else {
      pool.appendChild(el);
    }
  }
  grid?.classList.toggle('single-col', mainCount === 0 || sideCount === 0);
  window.dispatchEvent(new Event('apm:widgets'));
}

/* ---------- Persistent Hero Metrics (in-place 2s updates + hover sparklines) ---------- */

function updateBarSpan(span, pct, color) {
  if (!span) return;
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

let heroMounted = null;

function mountHero(coreCount, gpuAvailable, hasNvme, showCores, hideUnavailableGpu) {
  const cpuCard = $('m-cpu');
  cpuCard.innerHTML = `
    <div class="m-top"><span class="m-label">CPU</span><span class="m-top-right num" data-r="temp"></span></div>
    <div class="m-val-row"><span class="m-val num" data-r="val">0</span><span class="m-unit">%</span><span class="m-sub num" data-r="watts"></span><span class="m-hover-val num" data-r="hover"></span></div>
    ${sparkShell(C.cpu, 'g-cpu')}
    ${showCores ? '<div class="cores" data-r="cores"></div>' : ''}
    <div class="m-foot"><span data-r="info"></span><span>load <b class="num" data-r="load"></b></span></div>`;

  const coreSpans = [];
  if (showCores) {
    const coresWrap = cpuCard.querySelector('[data-r="cores"]');
    coresWrap.style.gridTemplateColumns = `repeat(${Math.max(1, coreCount)}, 1fr)`;
    for (let i = 0; i < coreCount; i++) {
      const sp = document.createElement('span');
      sp.className = 'core-bar';
      coresWrap.appendChild(sp);
      coreSpans.push(sp);
    }
  }

  const memCard = $('m-mem');
  memCard.innerHTML = `
    <div class="m-top"><span class="m-label">Memory</span><span class="m-top-right num" data-r="free"></span></div>
    <div class="m-val-row"><span class="m-val num" data-r="val">0</span><span class="m-unit">%</span><span class="m-sub num" data-r="sub"></span><span class="m-hover-val num" data-r="hover"></span></div>
    ${sparkShell(C.mem, 'g-mem')}
    <div class="barrow"><span>Swap</span><div class="bar"><span class="bar-fill" data-r="swapBar"></span></div><span class="num" data-r="swapVal"></span></div>
    <div class="m-foot"><span>cache <b class="num" data-r="cache"></b></span><span>tmpfs <b class="num" data-r="tmpfs"></b></span></div>`;

  const gpuCard = $('m-gpu');
  gpuCard.classList.toggle('hidden', !gpuAvailable && hideUnavailableGpu);
  let gpuRefs = { available: gpuAvailable };
  if (gpuAvailable) {
    gpuCard.innerHTML = `
      <div class="m-top"><span class="m-label">GPU</span><span class="m-top-right num" data-r="temp"></span></div>
      <div class="m-val-row"><span class="m-val num" data-r="val">0</span><span class="m-unit">%</span><span class="m-sub num" data-r="pwr"></span><span class="m-hover-val num" data-r="hover"></span></div>
      ${sparkShell(C.gpu, 'g-gpu')}
      <div class="barrow"><span>VRAM</span><div class="bar"><span class="bar-fill" data-r="vramBar"></span></div><span class="num" data-r="vramVal"></span></div>
      <div class="m-foot"><span data-r="name"></span><span>fan <b class="num" data-r="fan"></b></span></div>`;
    gpuRefs = {
      available: true,
      card: gpuCard,
      temp: gpuCard.querySelector('[data-r="temp"]'),
      val: gpuCard.querySelector('[data-r="val"]'),
      pwr: gpuCard.querySelector('[data-r="pwr"]'),
      hover: gpuCard.querySelector('[data-r="hover"]'),
      svg: gpuCard.querySelector('svg.spark'),
      vramBar: gpuCard.querySelector('[data-r="vramBar"]'),
      vramVal: gpuCard.querySelector('[data-r="vramVal"]'),
      name: gpuCard.querySelector('[data-r="name"]'),
      fan: gpuCard.querySelector('[data-r="fan"]'),
    };
  } else {
    gpuCard.innerHTML = `<div class="m-top"><span class="m-label">GPU</span></div><div class="m-val-row"><span class="m-val muted">—</span></div><div class="m-foot"><span>Unavailable</span></div>`;
  }

  const diskCard = $('m-disk');
  diskCard.innerHTML = `
    <div class="m-top"><span class="m-label">Disk</span><span class="m-top-right num" data-r="free"></span></div>
    <div class="m-val-row"><span class="m-val num" data-r="val">–</span><span class="m-unit">%</span><span class="m-sub num" data-r="sub"></span></div>
    <div class="m-bars">
      <div class="barrow"><span>Root /</span><div class="bar"><span class="bar-fill" data-r="rootBar"></span></div><span class="num" data-r="rootFree"></span></div>
      ${hasNvme ? '<div class="barrow"><span>NVMe</span><div class="bar"><span class="bar-fill" data-r="nvmeBar"></span></div><span class="num" data-r="nvmeFree"></span></div>' : ''}
    </div>
    <div class="m-foot"><span>Net <b class="num" data-r="net"></b></span><span>Disk <b class="num" data-r="dio"></b></span></div>`;

  heroMounted = {
    coreCount,
    gpuAvailable,
    hasNvme,
    showCores,
    hideUnavailableGpu,
    cpu: {
      card: cpuCard,
      watts: cpuCard.querySelector('[data-r="watts"]'),
      temp: cpuCard.querySelector('[data-r="temp"]'),
      val: cpuCard.querySelector('[data-r="val"]'),
      hover: cpuCard.querySelector('[data-r="hover"]'),
      svg: cpuCard.querySelector('svg.spark'),
      cores: coreSpans,
      info: cpuCard.querySelector('[data-r="info"]'),
      load: cpuCard.querySelector('[data-r="load"]'),
    },
    mem: {
      card: memCard,
      free: memCard.querySelector('[data-r="free"]'),
      val: memCard.querySelector('[data-r="val"]'),
      sub: memCard.querySelector('[data-r="sub"]'),
      hover: memCard.querySelector('[data-r="hover"]'),
      svg: memCard.querySelector('svg.spark'),
      swapBar: memCard.querySelector('[data-r="swapBar"]'),
      swapVal: memCard.querySelector('[data-r="swapVal"]'),
      cache: memCard.querySelector('[data-r="cache"]'),
      tmpfs: memCard.querySelector('[data-r="tmpfs"]'),
    },
    gpu: gpuRefs,
    disk: {
      card: diskCard,
      free: diskCard.querySelector('[data-r="free"]'),
      val: diskCard.querySelector('[data-r="val"]'),
      sub: diskCard.querySelector('[data-r="sub"]'),
      rootBar: diskCard.querySelector('[data-r="rootBar"]'),
      rootFree: diskCard.querySelector('[data-r="rootFree"]'),
      nvmeBar: diskCard.querySelector('[data-r="nvmeBar"]'),
      nvmeFree: diskCard.querySelector('[data-r="nvmeFree"]'),
      net: diskCard.querySelector('[data-r="net"]'),
      dio: diskCard.querySelector('[data-r="dio"]'),
    },
  };

  bindSparkHover(heroMounted.cpu.svg, () => history, 'cpuPct', 100, (pt, v) => {
    setText(heroMounted.cpu.hover, pt ? `${Math.round(v)}% · ${fmtClock(pt.ts)}` : '');
  });
  bindSparkHover(heroMounted.mem.svg, () => history, 'memPct', 100, (pt, v) => {
    setText(heroMounted.mem.hover, pt ? `${v.toFixed(0)}% · ${fmtClock(pt.ts)}` : '');
  });
  if (gpuAvailable) {
    bindSparkHover(heroMounted.gpu.svg, () => history, 'gpuPct', 100, (pt, v) => {
      setText(heroMounted.gpu.hover, pt ? `${Math.round(v)}% · ${fmtClock(pt.ts)}` : '');
    });
  }
}

function renderHero(s) {
  if (getActiveTab() !== 'overview') return;
  const prefs = getPrefs();
  const { system, hardware, storage } = s;
  const cpu = system.cpu;
  const mem = system.memory;
  const gpu = hardware.gpu;
  const root = storage.filesystems.find((f) => f.mount === '/');
  const nvme = storage.filesystems.find((f) => f.mount !== '/' && f.filesystem.startsWith('/dev/') && !f.mount.startsWith('/boot'));
  const gpuAvail = Boolean(gpu?.available);
  const coreCount = cpu.perCorePct.length;
  const hasNvme = Boolean(nvme);

  if (
    !heroMounted ||
    heroMounted.coreCount !== coreCount ||
    heroMounted.gpuAvailable !== gpuAvail ||
    heroMounted.hasNvme !== hasNvme ||
    heroMounted.showCores !== prefs.showCores ||
    heroMounted.hideUnavailableGpu !== prefs.hideUnavailableGpu
  ) {
    mountHero(coreCount, gpuAvail, hasNvme, prefs.showCores, prefs.hideUnavailableGpu);
  }

  const h = heroMounted;
  const tu = prefs.tempUnit;
  const cpuTemp = (hardware.sensors.find((x) => x.chip === 'CPU' && x.label === 'Tctl') || hardware.sensors.find((x) => x.chip === 'CPU'))?.tempC;

  // CPU
  setText(h.cpu.temp, cpuTemp != null ? fmtTemp(cpuTemp, tu) : '');
  h.cpu.temp.className = `m-top-right num ${tempSev(cpuTemp, 'CPU')}`;
  setText(h.cpu.val, cpu.usagePct.toFixed(0));
  setText(h.cpu.watts, hardware.power?.watts != null ? `${Math.round(hardware.power.watts)} W` : '');
  h.cpu.card.dataset.sev = cpu.usagePct >= 90 || (cpuTemp != null && cpuTemp >= 85) ? 'bad' : cpu.usagePct >= 75 ? 'warn' : '';
  updateSpark(h.cpu.svg, history, 'cpuPct', 100);
  if (h.cpu.cores.length) {
    for (let i = 0; i < coreCount; i++) {
      const p = cpu.perCorePct[i] || 0;
      const sp = h.cpu.cores[i];
      const scale = (Math.max(8, Math.min(100, p)) / 100).toFixed(3);
      if (sp.dataset.s !== scale) {
        sp.dataset.s = scale;
        sp.style.transform = `scaleY(${scale})`;
        sp.title = `Core ${i}: ${p}%`;
      }
      const col = levelColor(p) || C.cpu;
      if (sp.dataset.c !== col) {
        sp.dataset.c = col;
        sp.style.background = col;
      }
    }
  }
  setText(h.cpu.info, `${cpu.cores} threads · ${(cpu.avgMhz / 1000).toFixed(1)} GHz`);
  setText(h.cpu.load, String(cpu.loadAvg[0]));

  // Memory
  setText(h.mem.free, `${fmtBytes(mem.available)} free`);
  setText(h.mem.val, mem.usedPct.toFixed(0));
  setText(h.mem.sub, `${fmtBytes(mem.used)} / ${fmtBytes(mem.total)}`);
  h.mem.card.dataset.sev = mem.usedPct >= 92 ? 'bad' : mem.usedPct >= 80 ? 'warn' : '';
  updateSpark(h.mem.svg, history, 'memPct', 100);
  updateBarSpan(h.mem.swapBar, mem.swapPct, levelColor(mem.swapPct) || C.warn);
  setText(h.mem.swapVal, fmtBytes(mem.swapUsed));
  setText(h.mem.cache, fmtBytes(mem.cached + mem.buffers));
  setText(h.mem.tmpfs, fmtBytes(mem.shared));

  // GPU
  if (gpuAvail) {
    const vram = gpu.memTotalMB ? (gpu.memUsedMB / gpu.memTotalMB) * 100 : 0;
    setText(h.gpu.temp, gpu.tempC != null ? fmtTemp(gpu.tempC, tu) : '');
    h.gpu.temp.className = `m-top-right num ${tempSev(gpu.tempC, 'GPU')}`;
    setText(h.gpu.val, String(gpu.utilPct ?? 0));
    setText(h.gpu.pwr, gpu.powerDrawW != null ? `${Math.round(gpu.powerDrawW)} W` : '');
    h.gpu.card.dataset.sev = (gpu.tempC != null && gpu.tempC >= 85) ? 'bad' : vram >= 92 ? 'warn' : '';
    updateSpark(h.gpu.svg, history, 'gpuPct', 100);
    updateBarSpan(h.gpu.vramBar, vram, C.gpu);
    setText(h.gpu.vramVal, `${(gpu.memUsedMB / 1024).toFixed(1)}/${(gpu.memTotalMB / 1024).toFixed(0)} GB`);
    setText(h.gpu.name, gpu.name.replace('NVIDIA GeForce ', ''));
    setText(h.gpu.fan, `${gpu.fanPct ?? 0}%`);
  }

  // Storage & I/O
  setText(h.disk.free, root ? `${fmtBytes(root.availBytes)} free` : '');
  setText(h.disk.val, root ? root.usedPct.toFixed(0) : '–');
  setText(h.disk.sub, root ? `${fmtBytes(root.usedBytes)} / ${fmtBytes(root.totalBytes)}` : '');
  h.disk.card.dataset.sev = root && root.usedPct >= 95 ? 'bad' : root && root.usedPct >= 85 ? 'warn' : '';
  if (root) {
    updateBarSpan(h.disk.rootBar, root.usedPct, levelColor(root.usedPct, 80, 92) || C.meter);
    setText(h.disk.rootFree, `${fmtBytes(root.availBytes)}`);
  }
  if (nvme && h.disk.nvmeBar) {
    updateBarSpan(h.disk.nvmeBar, nvme.usedPct, levelColor(nvme.usedPct, 80, 92) || C.meter);
    setText(h.disk.nvmeFree, `${fmtBytes(nvme.availBytes)}`);
  }
  const fmtShortIo = (b) => {
    if (!Number.isFinite(b) || b < 1024) return `${Math.round(b || 0)}B`;
    if (b < 1024 ** 2) return `${(b / 1024).toFixed(0)}K`;
    if (b < 1024 ** 3) return `${(b / 1024 ** 2).toFixed(1)}M`;
    return `${(b / 1024 ** 3).toFixed(1)}G`;
  };
  setText(h.disk.net, `↓ ${fmtShortIo(system.network.rxBytesPerSec)} ↑ ${fmtShortIo(system.network.txBytesPerSec)}`);
  setText(h.disk.dio, `R ${fmtShortIo(system.diskIo.readBytesPerSec)} W ${fmtShortIo(system.diskIo.writeBytesPerSec)}`);
}

/* ---------- AI Capacity & Accounts ---------- */

function limitForecastMap() {
  const f = getForecasts();
  const map = new Map();
  for (const item of f?.limits || []) {
    if (item.willHit) map.set(`${item.id}:${item.win}`, item);
  }
  return map;
}

function diskForecastMap() {
  const f = getForecasts();
  const map = new Map();
  for (const d of f?.disks || []) {
    if (d.status === 'ok' && d.etaMs < 365 * 86_400_000) map.set(d.mount, d);
  }
  return map;
}

function syncLimitsModeButtons() {
  const mode = getPrefs().limitsMode;
  for (const group of document.querySelectorAll('[data-limits-mode]')) {
    for (const b of group.querySelectorAll('button[data-mode]')) {
      press(b, b.dataset.mode === mode);
    }
  }
}

function meterColor(usedPct) {
  return usedPct >= 90 ? C.bad : usedPct >= 70 ? C.warn : C.meter;
}

function displayPct(usedPct, mode) {
  if (!Number.isFinite(usedPct)) return null;
  const clamped = Math.max(0, Math.min(100, usedPct));
  return mode === 'left' ? Math.round(100 - clamped) : Math.round(clamped);
}

function compactLimitRow(a, mode, pins, fMap) {
  const pinned = pins.has(a.id);
  const name = `${pdot(a)}<span class="name">${esc(a.label)}</span>${pinned ? `<span class="pin-mark" title="Pinned">${icon('star', 'fill')}</span>` : ''}`;
  const open = `data-acct="${esc(a.id)}" ${opens(`acct-${a.id}`)}`;

  if (a.status === 'untracked') {
    return `<div class="cl err" ${open}><span class="cl-n">${name}</span><span class="cl-note">Not tracked</span></div>`;
  }
  if (isLimitErr(a)) {
    return `<div class="cl err" ${open} title="${esc(a.note || '')}"><span class="cl-n">${name}</span><span class="cl-note warn">${limitErrLabel(a)}</span></div>`;
  }
  if (!Number.isFinite(a.sessionUsedPct) && !Number.isFinite(a.weeklyUsedPct)) {
    return `<div class="cl err" ${open}><span class="cl-n">${name}</span><span class="cl-note">Checking…</span></div>`;
  }

  const mini = (used, label, short, winKey) => {
    const ok = Number.isFinite(used);
    const val = displayPct(used, mode);
    const col = ok ? meterColor(used) : 'var(--faint)';
    const eta = fMap.get(`${a.id}:${winKey}`);
    const tip = `${label}: ${ok ? `${Math.round(used)}% used (${Math.round(100 - used)}% left)` : 'n/a'}${eta ? ` · hits cap ~${fmtEta(eta.etaMs)}` : ''}`;
    return `<span class="mb" title="${esc(tip)}"><em>${short}</em><span class="bar"><span style="width:${ok ? val : 0}%;background:${col}"></span></span><b class="num" style="${ok && used >= 90 ? `color:${C.bad}` : ''}">${ok ? `${val}%` : '–'}</b></span>`;
  };

  const resetTip = a.limitReached ? ` · resets ${cappedReset(a)}` : '';
  return `<div class="cl ${a.limitReached ? 'capped' : ''}" ${open} title="${esc(`${a.label}${resetTip}`)}">
    <span class="cl-n">${name}</span>
    ${mini(a.sessionUsedPct, a.sessionLabel || '5-hour', '5h', 'session')}
    ${mini(a.weeklyUsedPct, a.weeklyLabel || 'Weekly', 'wk', 'weekly')}
  </div>`;
}

function fullLimitRow(a, mode, pins, fMap) {
  const pinned = pins.has(a.id);
  let tag = '';
  if (a.limitReached) tag = `<span class="tag bad">At limit ${esc(cappedReset(a))}</span>`;
  else if (a.status === 'error') tag = `<span class="tag bad">${esc(limitErrLabel(a))}</span>`;
  else if (a.status === 'rate-limited') tag = '<span class="tag warn">Rate-limited</span>';
  else if (a.stale && a.updatedAt) tag = '<span class="tag">Cached</span>';
  else if (a.status === 'untracked') tag = '<span class="tag">Untracked</span>';
  else if (a.plan) tag = `<span class="tag">${esc(a.plan)}</span>`;

  const pinBtn = `<button type="button" class="pin-btn ${pinned ? 'pinned' : ''}" data-pin-acct="${esc(a.id)}" aria-pressed="${pinned}" aria-label="${pinned ? 'Unpin' : 'Pin'} ${esc(a.label)}" title="${pinned ? 'Unpin from Overview' : 'Pin to Overview'}" data-k="pin-${esc(a.id)}">${icon('star', pinned ? 'fill' : '')}</button>`;
  const name = `<div class="lt-name">${pinBtn}${pdot(a)}<button type="button" class="name" data-acct="${esc(a.id)}" data-k="acct-${esc(a.id)}">${esc(a.label)}</button>${tag}</div>`;

  if (a.status === 'untracked') {
    return `<div class="lt-row muted-row">${name}<div class="lt-note muted">No limit API</div></div>`;
  }
  if (isLimitErr(a)) {
    return `<div class="lt-row">${name}<div class="lt-note">${esc(a.note || 'Unavailable')}</div></div>`;
  }

  const winCell = (used, label, resetIso, winKey) => {
    const ok = Number.isFinite(used);
    const val = displayPct(used, mode);
    const col = ok ? meterColor(used) : 'var(--faint)';
    const eta = fMap.get(`${a.id}:${winKey}`);
    const suffix = mode === 'left' ? '% left' : '%';
    return `<div class="lw">
      <div class="lw-top">
        <em>${esc(label)}</em>
        <b class="num" style="${ok && used >= 70 ? `color:${col}` : ''}">${ok ? `${val}${suffix}` : '—'}</b>
      </div>
      ${barHtml(ok ? val : 0, col)}
      <div class="lw-sub">
        <span>${esc(ok && resetIso ? `Resets ${resetIn(resetIso)}`.replace('Resets resetting', 'Resetting now') : '')}</span>
        ${eta ? `<span class="lw-eta">~${fmtEta(eta.etaMs)} to cap</span>` : ''}
      </div>
    </div>`;
  };

  const banked = (a.resets || []).filter(r => !r.expiresAt || Date.parse(r.expiresAt) > Date.now()).map(r => {
    const expiry = r.expiresAt ? ' · expires ' + resetIn(r.expiresAt) : '';
    const canUse = resetAdmin && !a.stale && r.redeemable && !pendingResets.has(r.ref);
    return `<div class="lt-sub banked-reset"><span>${r.availableCount} × ${esc(r.label)}${esc(expiry)}${r.redeemable ? '' : ' · waiting for T3'}</span>
      ${canUse ? `<button class="btn" type="button" data-reset="${esc(r.ref)}" aria-label="Use reset for ${esc(a.label)}">Use reset</button>` : ''}
    </div>`;
  }).join('');

  const extraNote = a.note
    ? `<div class="lt-sub"><span>${a.stale && a.updatedAt ? `${ago(a.updatedAt)} · ` : ''}${esc(a.note)}</span></div>`
    : '';

  return `<div class="lt-row ${a.limitReached ? 'capped' : ''}">
    ${name}
    ${winCell(a.sessionUsedPct, a.sessionLabel || '5-hour', a.sessionResetsAt, 'session')}
    ${winCell(a.weeklyUsedPct, a.weeklyLabel || 'Weekly', a.weeklyResetsAt, 'weekly')}
    ${banked}
    ${extraNote}
  </div>`;
}

function sortAccounts(accounts, sortMode, pins) {
  return [...accounts].sort((x, y) => {
    const px = pins.has(x.id) ? 1 : 0;
    const py = pins.has(y.id) ? 1 : 0;
    if (px !== py) return py - px;

    if (sortMode === 'name') return (x.label || '').localeCompare(y.label || '');
    if (sortMode === 'reset') {
      const rx = Math.min(Date.parse(x.sessionResetsAt) || Infinity, Date.parse(x.weeklyResetsAt) || Infinity);
      const ry = Math.min(Date.parse(y.sessionResetsAt) || Infinity, Date.parse(y.weeklyResetsAt) || Infinity);
      return rx - ry;
    }
    if (sortMode === 'pressure') {
      const ux = x.limitReached ? 200 : isLimitErr(x) || x.status === 'untracked' ? -1 : accountMaxUsed(x);
      const uy = y.limitReached ? 200 : isLimitErr(y) || y.status === 'untracked' ? -1 : accountMaxUsed(y);
      return uy - ux;
    }
    // Default: 'headroom' — best available accounts first!
    return accountHeadroom(y) - accountHeadroom(x);
  });
}

function renderLimits(l, force = false) {
  if (!l?.accounts) return;
  if (!force && renderedRevs.limits === revs.limits) return;
  renderedRevs.limits = revs.limits;

  const prefs = getPrefs();
  const mode = prefs.limitsMode;
  const pins = new Set(prefs.pinnedAccounts);
  const hidden = new Set(prefs.hiddenAccounts);
  const fMap = limitForecastMap();
  syncLimitsModeButtons();

  const meta = l.refreshing ? 'Refreshing…' : l.updatedAt ? fmtClock(l.updatedAt) : 'Waiting…';
  setText($('limits-meta'), `${l.accounts.length} accounts · ${meta}`);

  const readyCount = l.accounts.filter((a) => !a.limitReached && !isLimitErr(a) && a.status !== 'untracked' && accountHeadroom(a) > 10).length;
  const capped = l.accounts.filter((a) => a.limitReached).length;
  setText($('ov-limits-meta'), `${readyCount} ready${capped ? ` · ${capped} at limit` : ''}`);

  // Overview widget
  const compactEl = $('limits-compact');
  if (compactEl && compactEl.offsetParent) {
    let ovList = l.accounts.filter((a) => !hidden.has(a.id));
    if (!prefs.showUntrackedAi) ovList = ovList.filter((a) => a.status !== 'untracked');
    if (ovLimitsFilter === 'ready') ovList = ovList.filter((a) => accountHeadroom(a) > 10);
    const sortMode = mode === 'left' ? 'headroom' : 'pressure';
    ovList = sortAccounts(ovList, sortMode, pins);
    setHtml(compactEl, ovList.length
      ? ovList.map((a) => compactLimitRow(a, mode, pins, fMap)).join('')
      : '<div class="empty">No accounts match this filter</div>');
  }

  // Full AI view
  if (getActiveTab() === 'ai') {
    const providers = [...new Set(l.accounts.map((a) => a.provider).filter(Boolean))];
    const pBar = $('ai-providers');
    if (pBar) {
      const chips = ['all', ...providers];
      setHtml(pBar, chips.map((p) => `<button type="button" class="pill" aria-pressed="${aiProvider === p}" data-prov="${esc(p)}" data-k="prov-${esc(p)}">${p === 'all' ? 'All' : esc(p)}</button>`).join(''));
    }
    const q = aiQuery.trim().toLowerCase();
    let list = l.accounts.filter((a) => {
      if (!prefs.showUntrackedAi && a.status === 'untracked' && aiProvider === 'all' && !q) return false;
      if (aiProvider !== 'all' && a.provider !== aiProvider) return false;
      if (q && !`${a.label} ${a.provider} ${a.plan || ''} ${a.subtitle || ''}`.toLowerCase().includes(q)) return false;
      return true;
    });
    list = sortAccounts(list, aiSort, pins);
    setHtml($('limits-grid'), list.length
      ? list.map((a) => fullLimitRow(a, mode, pins, fMap)).join('')
      : '<div class="empty">No accounts match this filter</div>');
  }
}

/* ---------- Active Agents (T3 Code) ---------- */

const HEALTH_LABEL = { cpu: 'High CPU', rss: 'High RAM', procs: 'Proc spike' };

function agentRowHtml(a, idx) {
  const issues = a.health?.issues || [];
  const treeProcs = a.tree?.procs > 1 ? ` · ${a.tree.procs} procs` : '';
  const workspace = shortWorkspace(a.workspace) || a.workspace || 'No workspace';
  const badge = issues.length
    ? `<span class="tag bad">${esc(issues.map((i) => HEALTH_LABEL[i.kind] || i.kind).join(' · '))}</span>`
    : '';
  return `<div class="agent-row" data-agent-idx="${idx}" ${opens(`agent-${a.pid}`)}>
    <div class="agent-primary">${pdot(a)}<span>${esc(workspace)}</span>${badge}</div>
    <div class="agent-sub">${esc(a.account || a.provider)}${a.model ? ` · ${esc(shortModel(a.model))}` : ''}${treeProcs}</div>
    <div class="agent-stats num"><b>${a.cpuPct.toFixed(0)}%</b><small>${fmtBytes(a.tree?.rssBytes || a.rssBytes)}</small></div>
  </div>`;
}

function renderT3(t3, force = false) {
  if (!t3) return;
  if (!force && renderedRevs.t3 === revs.t3) return;
  renderedRevs.t3 = revs.t3;

  setText($('t3-meta'), `T3 Code ${t3.service.active ? 'running' : t3.service.state} · ${fmtBytes(t3.service.memoryBytes)}`);
  setText($('ov-agents-meta'), `${t3.agents.length} running`);

  const stuckHtml = (t3.health?.stuck || []).map((r) => `
    <div class="agent-row">
      <div class="agent-primary"><span class="tag warn">Stuck ${r.idleMin}m</span><span>${esc(r.project || r.title || 'Thread')}</span></div>
      <div class="agent-sub">${esc(r.title || '')}</div>
    </div>`).join('');

  const sortedAgents = [...t3.agents].map((a, origIdx) => ({ a, origIdx }))
    .sort((x, y) => (y.a.health?.issues?.length || 0) - (x.a.health?.issues?.length || 0) || y.a.cpuPct - x.a.cpuPct || y.a.rssBytes - x.a.rssBytes);

  const body = stuckHtml + (sortedAgents.length
    ? sortedAgents.map(({ a, origIdx }) => agentRowHtml(a, origIdx)).join('')
    : '<div class="empty">No agent processes running</div>');

  if ($('ov-agents')?.offsetParent) setHtml($('ov-agents'), body);
  if (getActiveTab() === 'agents') setHtml($('agents'), body);
}

/* ---------- GitHub Runners ---------- */

const RUNNER_STATE_LABEL = { busy: 'Busy', idle: 'Idle', standby: 'Standby', down: 'Offline' };
const runnerIssue = (r) => r.state === 'down' || r.workWarn || r.journalErrorCount > 0 || r.recentFailures > 0;

function renderRunners(rd, force = false) {
  if (!rd?.runners) return;
  if (!force && renderedRevs.runners === revs.runners) return;
  renderedRevs.runners = revs.runners;

  const scope = getScope();
  const { runners, summary, alerts } = scopedRunners(rd, scope);
  const multiHost = (scope === 'all' || scope === 'local') && runners.some(r => r.host);
  const hostHeading = (r, i, list) => multiHost && (!i || list[i - 1].host !== r.host)
    ? `<h3 class="runner-host">${esc(r.host || 'This PC')}</h3>` : '';
  const counts = `${summary.busy}/${summary.active} busy${summary.standby ? ` · ${summary.standby} on standby` : ''}${summary.down ? ` · ${summary.down} offline` : ''}`;
  setText($('runners-meta'), `${counts} · ${fmtBytes(summary.totalWorkBytes)} of work files`);
  setText($('ov-runners-meta'), counts);

  // Overview adaptive widget: busy jobs listed first, then compact matrix
  const ovEl = $('ov-runners');
  if (ovEl && ovEl.offsetParent) {
    if (!runners.length) {
      ovEl.innerHTML = '<div class="empty">No runners</div>';
    } else {
      const busyRunners = runners.filter((r) => r.busy);
      const busyHtml = busyRunners.length
        ? `<div class="ov-busy-list">${busyRunners.map((r) => `<div class="ov-busy-item" data-runner="${esc(r.name)}" ${opens(`busy-${r.name}`)}><b>${esc(r.host ? r.name : r.name.replace(/^.*-(\d+)$/, '#$1'))}</b><span>${esc(r.currentJob || 'Running job')}</span></div>`).join('')}</div>`
        : '';
      const matrix = `<div class="runner-matrix">${runners.map((r, i) => {
        const st = r.state;
        const short = r.name.replace(/^.*-(\d+)$/, '#$1');
        return hostHeading(r, i, runners) + `<button type="button" class="rm-cell ${st}" data-runner="${esc(r.name)}" data-k="rm-${esc(r.name)}" title="${esc(`${r.name} · ${st}${r.currentJob ? `: ${r.currentJob}` : ''}`)}"><i></i>${esc(short)}</button>`;
      }).join('')}</div>`;
      setHtml(ovEl, busyHtml + matrix);
    }
  }

  // Machine full runners list
  if (getActiveTab() === 'machine') {
    const downNames = runners.filter((r) => r.state === 'down').map((r) => r.name);
    const otherAlerts = alerts.filter((a) => !/inactive|dead|down/i.test(a.message));
    const banners = [];
    if (downNames.length === 1) banners.push(`<div class="banner bad">${esc(downNames[0])} is offline</div>`);
    else if (downNames.length > 1) banners.push(`<div class="banner bad">${downNames.length} of ${runners.length} runners are offline. Their services are not running.</div>`);
    for (const a of otherAlerts.slice(0, 2)) {
      banners.push(`<div class="banner ${a.severity === 'error' ? 'bad' : 'warn'}">${esc(a.message)}</div>`);
    }
    setHtml($('runners-alerts'), banners.join(''));

    const issueCount = runners.filter(runnerIssue).length;
    const issBtn = document.querySelector('#runners-filter button[data-f="issues"]');
    if (issBtn) issBtn.innerHTML = `Issues<span class="n num">${issueCount}</span>`;
    let list = runners;
    if (runnersFilter === 'busy') list = runners.filter((r) => r.busy);
    else if (runnersFilter === 'issues') list = runners.filter(runnerIssue);

    const canAct = scope === 'local' && actionsEnabled();
    setHtml($('runners-grid'), list.length
      ? list.map((r, i) => {
          const st = r.state;
          const job = r.busy && r.currentJob ? esc(r.currentJob) : r.lastJob ? esc(r.lastJob.name) : '<span class="faint">No job yet</span>';
          const res = r.lastJob?.result?.toLowerCase();
          const last = r.busy
            ? '<span class="rl-res busy">Running</span>'
            : r.lastJob
              ? `<span class="rl-res ${res === 'succeeded' ? 'ok' : 'fail'}">${res === 'succeeded' ? 'Passed' : 'Failed'} ${ago(r.lastJob.finishedAt)} ago</span>`
              : '<span></span>';
          const restartBtn = canAct && r.service?.unit
            ? `<button type="button" class="icon-btn" data-k="restart-${esc(r.name)}" aria-label="Restart ${esc(r.name)}" data-restart-unit="${esc(r.service.unit)}" data-restart-name="${esc(r.name)}" title="Restart runner">${icon('refresh')}</button>`
            : '';
          return hostHeading(r, i, list) + `<div class="rl ${st}" data-runner="${esc(r.name)}" ${opens(`rl-${r.name}`)}>
            <span class="rl-dot"></span>
            <b>${esc(r.name)}<small>${RUNNER_STATE_LABEL[st]}</small></b>
            <span class="rl-job" title="${esc(r.currentJob || r.lastJob?.name || r.repo || '')}">${job}</span>
            ${last}
            <span class="rl-work num ${r.workWarn ? 'warn' : ''}">${fmtBytes(r.workBytes)}${r.service.nRestarts ? ` · ${r.service.nRestarts} restarts` : ''}</span>
            ${restartBtn}
          </div>`;
        }).join('')
      : `<div class="empty">${runners.length ? 'No runners match this filter' : 'No runners found'}</div>`);
  }
}

/* ---------- Thermals & Power ---------- */

const sensorHtml = (c) => c.hist
  ? `<button type="button" class="sensor ${c.sev}"${c.hist} data-k="s-${esc(c.label)}" title="Show history"><span>${esc(c.label)}</span><b class="num">${esc(c.val)}</b></button>`
  : `<div class="sensor ${c.sev}"><span>${esc(c.label)}</span><b class="num">${esc(c.val)}</b></div>`;

function renderSensors(s) {
  const sensors = s.hardware?.sensors || [];
  const gpu = s.hardware?.gpu;
  const pwr = s.hardware?.power;
  const tu = getPrefs().tempUnit;

  // Deduplicate redundant NVMe Sensor 1 when Composite exists, and format clean labels
  const compositeChips = new Set(sensors.filter((x) => x.label === 'Composite').map((x) => x.chip));
  const dimmSeen = { n: 0 };
  const chips = [];
  for (const x of sensors) {
    if (x.label === 'Sensor 1' && compositeChips.has(x.chip)) continue;
    let lbl;
    if (x.chip === 'CPU') lbl = x.label === 'Tctl' ? 'CPU' : `CPU ${x.label}`;
    else if (x.chip.startsWith('nvme ')) lbl = x.chip.replace(/^nvme\s+nvme/i, 'NVMe ');
    else if (x.chip === 'DDR5 DIMM') { dimmSeen.n += 1; lbl = `DIMM ${dimmSeen.n}`; }
    else lbl = x.label === 'temp1' || x.label === 'Composite' ? x.chip : `${x.chip} ${x.label}`;
    const hist = x.chip === 'CPU' ? ' data-history="m-cpu" data-metric="cpuTemp"' : '';
    chips.push({ label: lbl, val: fmtTempPrecise(x.tempC, tu), sev: tempSev(x.tempC, x.chip), hist });
  }
  if (gpu?.available) {
    if (gpu.tempC != null) chips.push({ label: 'GPU', val: fmtTempPrecise(gpu.tempC, tu), sev: tempSev(gpu.tempC, 'GPU'), hist: ' data-history="m-gpu" data-metric="gpuTemp"' });
    if (gpu.powerDrawW != null) chips.push({ label: 'GPU power', val: `${Math.round(gpu.powerDrawW)} / ${Math.round(gpu.powerLimitW || 0)} W`, sev: '', hist: ' data-history="m-gpu"' });
  }
  if (pwr?.watts != null) {
    chips.push({ label: 'CPU power', val: `${Math.round(pwr.watts)} W`, sev: '', hist: '' });
  }

  if (getActiveTab() === 'machine' && $('sensors-strip')) {
    setHtml($('sensors-strip'), chips.map(sensorHtml).join('') || '<div class="empty">No sensors reported</div>');
  }
  if ($('ov-thermals')?.offsetParent) {
    setHtml($('ov-thermals'), chips.slice(0, 8).map(sensorHtml).join('') || '<div class="empty">No sensors reported</div>');
  }
}

/* ---------- Processes ---------- */

function renderProcs(force = false) {
  if (!snap?.processes) return;
  if (!force && renderedRevs.processes === revs.processes) return;
  renderedRevs.processes = revs.processes;

  const total = snap.processes.totalCount;
  setText($('procs-meta'), `${total} total`);
  setText($('ov-procs-meta'), `${total} total`);

  // Optional Overview widget
  if ($('ov-procs')?.offsetParent) {
    const top = snap.processes.topCpu.slice(0, 6);
    $('ov-procs').innerHTML = `<table>${top.map((p) => `<tr><td title="${esc(p.cmd)}">${esc(p.comm)}</td><td class="r num">${p.cpuPct.toFixed(1)}%</td><td class="r num muted">${fmtBytes(p.rssBytes)}</td></tr>`).join('')}</table>`;
  }

  if (getActiveTab() !== 'machine') return;
  const raw = procMode === 'cpu' ? snap.processes.topCpu : snap.processes.topMem;
  const q = procQuery.trim().toLowerCase();
  const list = (q ? raw.filter((p) => `${p.comm} ${p.cmd} ${p.pid}`.toLowerCase().includes(q)) : raw).slice(0, 25);
  const canAct = actionsEnabled();

  const header = '<div class="proc proc-head"><span>Process</span><span class="n pid">PID</span><span class="n">CPU</span><span class="n">RAM</span></div>';
  const rows = list.map((p) => {
    const open = expandedProcPid === p.pid;
    const stopBtn = canAct
      ? `<button type="button" class="btn danger" data-stop-pid="${p.pid}" data-stop-comm="${esc(p.comm)}">Stop</button>`
      : '';
    return `<div class="proc" data-proc-pid="${p.pid}" aria-expanded="${open}" ${opens(`proc-${p.pid}`)}>
      <span class="pn" title="${esc(p.cmd)}">${esc(p.comm)}</span>
      <span class="n mono faint pid">${p.pid}</span>
      <span class="n num">${p.cpuPct.toFixed(1)}%</span>
      <span class="n num">${fmtBytes(p.rssBytes)}</span>
      ${open ? `<div class="proc-detail"><code>PID ${p.pid} · ${esc(p.cmd || p.comm)}</code>${stopBtn}</div>` : ''}
    </div>`;
  }).join('');

  setHtml($('procs'), rows ? header + rows : '<div class="empty">No processes match this search</div>');
}

/* ---------- Storage, SMART, Docker ---------- */

function renderSmart(sm) {
  const el = $('smart');
  const meta = $('smart-meta');
  if (!el) return;
  if (!sm || sm.state === 'pending') {
    setText(meta, '');
    el.innerHTML = '';
    return;
  }
  if (sm.state !== 'ok') {
    setText(meta, { missing: 'smartctl not installed', denied: 'needs permission', none: 'no drives found' }[sm.state] || sm.state);
    el.innerHTML = `<div class="small muted" title="${esc(sm.hint || '')}">${esc(sm.state === 'missing' ? 'Install smartmontools for drive wear & health.' : sm.hint || 'Unavailable')}</div>`;
    return;
  }
  setText(meta, `${sm.drives.length} drive${sm.drives.length === 1 ? '' : 's'}`);
  el.innerHTML = sm.drives.map((d) => {
    const wear = d.percentUsed;
    const bad = d.passed === false || d.criticalWarning > 0 || d.errorsIncreased > 0;
    const rate = d.writeBytesPerDay == null ? '' : ` · ${fmtBytes(d.writeBytesPerDay)}/d`;
    const errs = d.kind === 'nvme' ? `${d.mediaErrors ?? 0} err` : `${d.reallocated ?? 0} realloc`;
    return `<div class="dir">
      <div class="dh">
        <b>${esc(d.model || d.device)}</b>
        <span class="num ${bad ? 'tag bad' : ''}">${bad ? 'Attention' : wear == null ? 'OK' : `${wear}% worn`}</span>
      </div>
      ${wear == null ? '' : barHtml(wear, bad ? C.bad : levelColor(wear) || C.meter)}
      <div class="small muted" style="margin-top:4px">${d.availableSpare == null ? '' : `${d.availableSpare}% spare · `}${d.bytesWritten == null ? '' : `${fmtBytes(d.bytesWritten)}${rate} · `}${d.powerOnHours ?? '?'}h · ${esc(errs)}</div>
    </div>`;
  }).join('');
}

function renderStorage(storage, docker, force = false) {
  if (!storage) return;
  const storageChanged = force || renderedRevs.storage !== revs.storage;
  const dockerChanged = force || renderedRevs.docker !== revs.docker;
  const dMap = diskForecastMap();

  // Optional Overview Storage widget
  if ($('ov-storage')?.offsetParent && (storageChanged || dockerChanged)) {
    const fs = (storage.filesystems || []).filter((f) => f.filesystem.startsWith('/dev/') && !f.mount.startsWith('/boot'));
    const buildCache = docker?.df?.find((r) => r.type === 'Build Cache');
    setText($('ov-storage-meta'), buildCache ? `Docker ${String(buildCache.reclaimable).replace(/\s*\(.*\)/, '')} reclaim` : '');
    $('ov-storage').innerHTML = fs.map((f) => {
      const fc = dMap.get(f.mount);
      return `<div>
        <div class="dh"><b>${esc(f.mount)}</b><span class="num">${fmtBytes(f.availBytes)} free${fc ? ` · <span class="tag warn">~${fmtEta(fc.etaMs)}</span>` : ''}</span></div>
        ${barHtml(f.usedPct, levelColor(f.usedPct, 80, 92) || C.meter)}
      </div>`;
    }).join('');
  }

  if (getActiveTab() !== 'storage') return;

  if (storageChanged) {
    renderedRevs.storage = revs.storage;
    setText($('storage-meta'), storage.scanning ? 'Scanning…' : '');
    renderSmart(storage.smart);

    const fs = (storage.filesystems || []).filter((f) => f.filesystem.startsWith('/dev/') && !f.mount.startsWith('/boot'));
    $('fs-list').innerHTML = fs.map((f) => {
      const fc = dMap.get(f.mount);
      return `<div class="fs-row"${f.mount === '/' ? ` data-history="m-disk" data-metric="disk" ${opens('fs-root')}` : ''}>
        <div class="dh">
          <span class="dh-left"><b>${esc(f.mount)}</b><span class="faint mono small">${esc(f.filesystem.replace('/dev/', ''))}</span>${fc ? `<span class="tag warn">full ~${fmtEta(fc.etaMs)}</span>` : ''}</span>
          <span class="dh-right num"><b>${f.usedPct.toFixed(0)}%</b> · ${fmtBytes(f.availBytes)} free of ${fmtBytes(f.totalBytes)}</span>
        </div>
        ${barHtml(f.usedPct, levelColor(f.usedPct, 80, 92) || C.meter, 'md')}
      </div>`;
    }).join('') || '<div class="empty">No disks found</div>';

    const allDirs = (storage.breakdown || []).filter((d) => d.bytes > 0);
    const cats = ['all', ...new Set(allDirs.map((d) => d.category).filter(Boolean))];
    const filterEl = $('dir-filter');
    if (filterEl) {
      setHtml(filterEl, cats.map((c) => `<button type="button" class="pill" aria-pressed="${dirCategory === c}" data-dcat="${esc(c)}" data-k="dcat-${esc(c)}">${c === 'all' ? 'All' : esc(c)}</button>`).join(''));
    }
    const dirs = (dirCategory === 'all' ? allDirs : allDirs.filter((d) => d.category === dirCategory)).slice(0, 14);
    const max = Math.max(1, ...dirs.map((d) => d.bytes));
    $('dirs').innerHTML = dirs.length
      ? dirs.map((d) => `<div class="dir">
          <div class="dh"><span>${esc(d.label.replace(/\s*\(.*\)$/, ''))}</span><span class="num muted">${fmtBytes(d.bytes)}</span></div>
          ${barHtml((d.bytes / max) * 100, C.meter)}
        </div>`).join('')
      : '<div class="empty">Calculating sizes…</div>';
  }

  if (dockerChanged) {
    renderedRevs.docker = revs.docker;
    if (!docker?.available) {
      setText($('docker-meta'), 'Unavailable');
      $('docker').innerHTML = '<div class="empty">Docker daemon unreachable</div>';
      $('docker-containers').innerHTML = '';
      return;
    }
    setText($('docker-meta'), `${docker.running}/${docker.total} running`);
    const names = { Images: 'Images', Containers: 'Containers', 'Local Volumes': 'Volumes', 'Build Cache': 'Build cache' };
    $('docker').innerHTML = (docker.df || []).map((r) => {
      const rec = String(r.reclaimable || '0B').replace(/\s*\(.*\)/, '');
      const bigReclaim = /GB/i.test(rec);
      return `<div class="dk">
        <div class="k">${esc(names[r.type] || r.type)}</div>
        <div class="v num">${esc(r.size)}</div>
        <div class="s ${bigReclaim ? 'reclaim' : ''}">${r.totalCount} · ${esc(rec)} reclaimable</div>
      </div>`;
    }).join('');

    const ctrs = docker.containers || [];
    $('docker-containers').innerHTML = ctrs.map((c) => {
      const bad = c.state === 'restarting' || c.status.includes('unhealthy');
      const cls = bad ? 'bad' : c.state === 'running' ? 'running' : '';
      return `<div class="dc-row ${cls}">
        <span class="dc-dot"></span>
        <span class="dc-name" title="${esc(`${c.name} (${c.image})`)}"><b>${esc(c.name)}</b><span>${esc(c.image)}</span></span>
        <span class="dc-status">${esc(c.status)}</span>
      </div>`;
    }).join('');
  }
}

/* ---------- Truthful Attention Strip & Unified Nav Badges ---------- */

function attentionItems(s) {
  const out = [];
  const add = (sev, tab, text, highlight = null) => out.push({ sev, tab, text, highlight });

  const acc = s.limits?.accounts || [];
  const capped = acc.filter((x) => x.limitReached);
  if (capped.length === 1) add('bad', 'ai', `${capped[0].label} capped · ${cappedReset(capped[0])}`, 'limits-grid');
  else if (capped.length > 1) add('bad', 'ai', `${capped.length} AI accounts capped`, 'limits-grid');

  const errs = acc.filter(isLimitErr);
  if (errs.length === 1) add('warn', 'ai', `${errs[0].label}: ${limitErrLabel(errs[0])}`, 'limits-grid');
  else if (errs.length > 1) add('warn', 'ai', `${errs.length} AI accounts need auth`, 'limits-grid');

  const hot = acc.filter((a) => !a.limitReached && !isLimitErr(a) && accountMaxUsed(a) >= 90);
  if (hot.length === 1) add('warn', 'ai', `${hot[0].label} ≥90%`, 'limits-grid');
  else if (hot.length > 1) add('warn', 'ai', `${hot.length} AI accounts ≥90%`, 'limits-grid');

  const down = (s.runners?.runners || []).filter((r) => r.state === 'down');
  if (down.length) add('bad', 'machine', `${down.length} runner${down.length > 1 ? 's' : ''} down`, 'runners-grid');
  for (const a of (s.runners?.alerts || []).slice(0, 2)) {
    if (!down.length || !/down|inactive/i.test(a.message)) {
      add(a.severity === 'error' ? 'bad' : 'warn', 'machine', a.message, 'runners-grid');
    }
  }

  if (!s.t3.service.active) add('bad', 'agents', 'T3 Code stopped', 'agents');
  const stuck = s.t3.health?.stuck || [];
  if (stuck.length) add('warn', 'agents', `${stuck.length} stuck agent${stuck.length > 1 ? 's' : ''}`, 'agents');
  const sick = s.t3.agents.filter((a) => a.health?.issues?.length);
  if (sick.length) add('warn', 'agents', `${sick.length} runaway agent${sick.length > 1 ? 's' : ''}`, 'agents');

  if (s.docker?.problems?.length) add('bad', 'storage', `${s.docker.problems.length} unhealthy container${s.docker.problems.length > 1 ? 's' : ''}`, 'docker-containers');

  for (const f of s.storage.filesystems.filter((x) => x.filesystem.startsWith('/dev/') && x.usedPct >= 85)) {
    add(f.usedPct >= 95 ? 'bad' : 'warn', 'storage', `${f.mount} ${f.usedPct.toFixed(0)}% full`, 'fs-list');
  }
  const drives = s.storage.smart?.drives || [];
  if (drives.some((d) => d.passed === false || d.criticalWarning > 0 || d.errorsIncreased > 0)) {
    add('bad', 'storage', 'Drive SMART alert', 'smart');
  }
  if (s.system.memory.usedPct >= 90) add('warn', 'overview', `RAM ${s.system.memory.usedPct.toFixed(0)}%`, 'm-mem');

  return out.sort((a, b) => (a.sev === b.sev ? 0 : a.sev === 'bad' ? -1 : 1));
}

/** Attention for the current scope: hub checks, fleet checks, or one peer's checks. */
function scopedAttention(s, scope) {
  if (!isMulti() || scope === 'local') return attentionItems(s);
  if (scope === 'all') return combinedAttention(pcs, s, attentionItems(s));
  return fleetAttention(scopedPCs(pcs, scope), s);
}

function renderNavAndAttention(s) {
  const scope = getScope();
  const items = scopedAttention(s, scope);
  const attKey = `${scope}|${getActiveTab()}|${Math.floor(Date.now() / 30_000)}|${JSON.stringify(items)}`;
  if (attKey !== lastAttentionKey) {
    lastAttentionKey = attKey;
    const href = (i) => `#${i.tab}${i.scope && i.scope !== 'all' && isMulti() ? `/${encodeURIComponent(i.scope)}` : ''}`;
    // The bar names the worst issue; the bell opens the full list.
    const top = items[0];
    setHtml($('attention'), top
      ? `<a class="att ${top.sev}" href="${esc(href(top))}" data-k="att-top" data-goto="${top.tab}"${top.scope ? ` data-goto-scope="${esc(top.scope)}"` : ''}${top.highlight ? ` data-highlight="${esc(top.highlight)}"` : ''}><i></i><span>${esc(top.text)}</span></a>${items.length > 1 ? `<button type="button" class="att-more" data-open-issues data-k="att-more">${items.length - 1} more</button>` : ''}`
      : '<span class="att ok"><i></i><span>No issues</span></span>');
    const bell = $('issues-badge');
    if (bell) {
      bell.textContent = String(items.length);
      bell.className = `badge ${top?.sev || ''}${top ? '' : ' hidden'}`;
      $('btn-alerts')?.setAttribute('aria-label', top ? `Alerts, ${items.length} current issue${items.length > 1 ? 's' : ''}` : 'Alerts, no current issues');
    }
    const listed = attentionList(items.map((i) => ({ scope: 'local', ...i })));
    setHtml($('issues-list'), listed);
    if (!isMulti() || scope === 'local') setHtml($('hub-attention'), items.length ? `<div class="fv-head"><h2>Needs attention</h2></div>${listed}` : '');
    const subs = {};
    for (const i of items) {
      const home = i.tab === getActiveTab() && i.highlight ? document.getElementById(i.highlight)?.closest('[data-in]')?.dataset.in : null;
      if (home && subs[home] !== 'bad') subs[home] = i.sev;
    }
    setSubSeverity(subs);

    const worst = {};
    for (const i of items) if (worst[i.tab] !== 'bad') worst[i.tab] = i.sev;
    if (items.length) worst.overview = items[0].sev;
    for (const t of document.querySelectorAll('.tab, .mtab')) {
      t.dataset.sev = worst[t.dataset.tab] || '';
    }
  }

  if (isMulti() && scope !== 'local') {
    const inScope = scopedPCs(pcs, scope);
    const metas = ['ai', 'agents', 'machine', 'storage'].map((v) => [v, navMeta(v, inScope, s)]);
    const key = `${scope}|${JSON.stringify(metas)}`;
    if (key !== lastNavMetaKey) {
      lastNavMetaKey = key;
      for (const [v, m] of metas) {
        const el = document.querySelector(`[data-meta="${v}"]`);
        if (el) { el.textContent = m.t; el.className = `nav-meta num ${m.c}`; }
      }
    }
    return;
  }

  // Concise unified badges directly on rail tabs (zero duplicate status chips!)
  const acc = s.limits?.accounts || [];
  const tracked = acc.filter((a) => a.status !== 'untracked');
  const capped = tracked.filter((a) => a.limitReached).length;
  const errs = tracked.filter(isLimitErr).length;
  const ready = tracked.filter((a) => !a.limitReached && !isLimitErr(a) && accountHeadroom(a) > 10).length;
  const aiMeta = capped ? { t: `${capped} at limit`, c: 'bad' } : errs ? { t: `${errs} err`, c: 'warn' } : tracked.length ? { t: `${ready} ready`, c: '' } : { t: '', c: '' };

  const agMeta = !s.t3.service.active ? { t: 'off', c: 'bad' } : { t: String(s.t3.agents.length), c: '' };

  const r = s.runners;
  const down = r?.summary?.down || 0;
  const mMeta = down ? { t: `${down} down`, c: 'bad' } : r?.summary?.busy ? { t: `${r.summary.busy} busy`, c: '' } : { t: '', c: '' };

  const root = s.storage?.filesystems?.find((f) => f.mount === '/');
  const stMeta = root ? { t: `${root.usedPct.toFixed(0)}%`, c: root.usedPct >= 95 ? 'bad' : root.usedPct >= 85 ? 'warn' : '' } : { t: '', c: '' };

  const navKey = `local|${aiMeta.t}:${aiMeta.c}|${agMeta.t}:${agMeta.c}|${mMeta.t}:${mMeta.c}|${stMeta.t}:${stMeta.c}`;
  if (navKey !== lastNavMetaKey) {
    lastNavMetaKey = navKey;
    const setMeta = (tab, { t, c }) => {
      const el = document.querySelector(`[data-meta="${tab}"]`);
      if (!el) return;
      el.textContent = t;
      el.className = `nav-meta num ${c}`;
    };
    setMeta('ai', aiMeta);
    setMeta('agents', agMeta);
    setMeta('machine', mMeta);
    setMeta('storage', stMeta);
  }
}

/* ---------- Contextual Inspector Drawer ---------- */

export function openInspector(title, html) {
  const dlg = $('inspector-sheet');
  if (!dlg) return;
  $('inspector-title').textContent = title;
  $('inspector-body').innerHTML = html;
  if (!dlg.open) dlg.showModal();
}

export function inspectHost() {
  if (!snap) return;
  const { host, cpu, memory } = snap.system;
  const gpu = snap.hardware?.gpu;
  const ips = host.ips.map((i) => `${i.iface}: ${i.address}`).join('\n') || '127.0.0.1';
  openInspector(host.hostname, `
    <div class="kv-grid">
      <div class="kv"><span>Uptime</span><b class="num">${fmtUptime(host.uptimeSec)}</b></div>
      <div class="kv"><span>OS / Arch</span><b>${esc(host.platform)} (${esc(host.arch)})</b></div>
      <div class="kv"><span>CPU</span><b>${esc(cpu.model)}</b></div>
      <div class="kv"><span>Threads / Load</span><b class="num">${cpu.cores} · ${cpu.loadAvg.join(', ')}</b></div>
      <div class="kv"><span>Memory</span><b class="num">${fmtBytes(memory.total)}</b></div>
      <div class="kv"><span>GPU</span><b>${gpu?.available ? `${esc(gpu.name)} (${esc(gpu.driver)})` : 'None'}</b></div>
    </div>
    <div class="cust-section"><h3>Network addresses</h3><pre class="code-box" style="margin:0">${esc(ips)}</pre></div>
  `);
}

function inspectAgent(idx) {
  const a = snap?.t3?.agents?.[idx];
  if (!a) return;
  const issues = a.health?.issues || [];
  const canStop = actionsEnabled();
  openInspector(shortWorkspace(a.workspace) || a.provider, `
    <div class="kv-grid">
      <div class="kv"><span>Provider / Account</span><b>${esc(a.account || a.provider)}</b></div>
      <div class="kv"><span>Model</span><b>${esc(a.model || 'default')}</b></div>
      <div class="kv"><span>PID</span><b class="mono">${a.pid}</b></div>
      <div class="kv"><span>Process CPU / RAM</span><b class="num">${a.cpuPct.toFixed(1)}% · ${fmtBytes(a.rssBytes)}</b></div>
      ${a.tree ? `<div class="kv"><span>Tree Processes</span><b class="num">${a.tree.procs}</b></div>
      <div class="kv"><span>Tree CPU / RAM</span><b class="num">${a.tree.cpuPct}% · ${fmtBytes(a.tree.rssBytes)}</b></div>` : ''}
    </div>
    <div class="cust-section"><h3>Workspace</h3><div class="code-box">${esc(a.workspace || '—')}</div></div>
    ${issues.length ? `<div class="banner bad">${issues.map((i) => esc(i.detail)).join('<br>')}</div>` : ''}
    ${canStop ? `<div class="btns"><button type="button" class="btn danger" id="insp-stop-agent">Stop process</button></div>` : ''}
  `);
  $('insp-stop-agent')?.addEventListener('click', async () => {
    if (await stopProcess(a.pid, a.provider)) $('inspector-sheet')?.close();
  });
}

function inspectRunner(name) {
  const r = snap?.runners?.runners?.find((x) => x.name === name);
  if (!r) return;
  const st = r.state;
  const canAct = getScope() === 'local' && actionsEnabled() && r.service?.unit;
  openInspector(r.name, `
    <div class="kv-grid">
      <div class="kv"><span>Status</span><b><span class="tag ${st === 'down' ? 'bad' : st === 'busy' ? 'accent' : st === 'standby' ? '' : 'ok'}">${st}</span></b></div>
      <div class="kv"><span>Scope</span><b>${esc(r.repo || r.scopeKind || '—')}</b></div>
      <div class="kv"><span>_work size</span><b class="num">${fmtBytes(r.workBytes)}</b></div>
      <div class="kv"><span>Restarts</span><b class="num">${r.service.nRestarts}</b></div>
      <div class="kv"><span>Service</span><b class="mono small">${esc(r.service.unit || r.service.activeState)}</b></div>
      <div class="kv"><span>Recent failures</span><b class="num">${r.recentFailures || 0}</b></div>
    </div>
    ${r.currentJob ? `<div class="cust-section"><h3>Current job</h3><div class="code-box">${esc(r.currentJob)}</div></div>` : ''}
    ${r.lastJob ? `<div class="cust-section"><h3>Last job</h3><div class="code-box">${esc(r.lastJob.name)} (${esc(r.lastJob.result || '?')} · ${ago(r.lastJob.finishedAt)})</div></div>` : ''}
    ${r.lastJournalError ? `<div class="cust-section"><h3>Last error</h3><div class="banner bad">${esc(r.lastJournalError)}</div></div>` : ''}
    ${canAct ? '<div class="btns"><button type="button" class="btn danger" id="insp-restart-runner">Restart runner</button></div>' : ''}
  `);
  $('insp-restart-runner')?.addEventListener('click', async () => {
    if (await restartRunner(r.service.unit, r.name)) $('inspector-sheet')?.close();
  });
}

export function inspectAccount(id) {
  const a = snap?.limits?.accounts?.find((x) => x.id === id);
  if (!a) return;
  const prefs = getPrefs();
  const pinned = prefs.pinnedAccounts.includes(id);
  const hidden = prefs.hiddenAccounts.includes(id);
  const fMap = limitForecastMap();
  const sFc = fMap.get(`${a.id}:session`);
  const wFc = fMap.get(`${a.id}:weekly`);
  openInspector(a.label, `
    <div class="kv-grid">
      <div class="kv"><span>Provider</span><b>${esc(a.provider)}</b></div>
      <div class="kv"><span>Plan / Status</span><b>${esc(a.plan || a.status)}</b></div>
      <div class="kv"><span>${esc(a.sessionLabel || '5-hour')}</span><b class="num">${Number.isFinite(a.sessionUsedPct) ? `${Math.round(a.sessionUsedPct)}% used (${Math.round(100 - a.sessionUsedPct)}% left)` : '—'}</b></div>
      <div class="kv"><span>Session reset</span><b>${esc(resetIn(a.sessionResetsAt) || '—')}${sFc ? ` · cap ~${fmtEta(sFc.etaMs)}` : ''}</b></div>
      <div class="kv"><span>${esc(a.weeklyLabel || 'Weekly')}</span><b class="num">${Number.isFinite(a.weeklyUsedPct) ? `${Math.round(a.weeklyUsedPct)}% used (${Math.round(100 - a.weeklyUsedPct)}% left)` : '—'}</b></div>
      <div class="kv"><span>Weekly reset</span><b>${esc(resetIn(a.weeklyResetsAt) || '—')}${wFc ? ` · cap ~${fmtEta(wFc.etaMs)}` : ''}</b></div>
    </div>
    ${a.note ? `<div class="banner warn">${esc(a.note)}</div>` : ''}
    <div class="btns">
      <button type="button" class="btn ghost" id="insp-pin-acct">${icon('star', pinned ? 'fill' : '')}${pinned ? 'Unpin from Overview' : 'Pin to Overview'}</button>
      <button type="button" class="btn ghost" id="insp-hide-acct">${hidden ? 'Show on Overview' : 'Hide from Overview'}</button>
    </div>
  `);
  $('insp-pin-acct')?.addEventListener('click', () => { togglePinAccount(id); inspectAccount(id); });
  $('insp-hide-acct')?.addEventListener('click', () => { toggleHideAccount(id); inspectAccount(id); });
}

/* ---------- Core Render Loop ---------- */

function renderNow() {
  rafPending = false;
  if (!snap || paused) return;
  const s = snap;
  const h = s.system.host;
  const hostKey = `${isMulti()}|${h.hostname}|${Math.floor(h.uptimeSec / 60)}`;
  if (hostKey !== lastHostKey) {
    lastHostKey = hostKey;
    setText($('host-name'), h.hostname);
    setText($('host-sub'), `${isMulti() ? 'Hub · ' : ''}up ${fmtUptime(h.uptimeSec)}`);
  }

  const timeBucket = Math.floor(Date.now() / 30_000);
  const timeTick = timeBucket !== lastTimeBucket;
  lastTimeBucket = timeBucket;

  renderNavAndAttention(s);
  renderScopeSection(s);
  renderRunners(s.runners, timeTick);
  renderFleetSlots(s);
  // Hub panels render only while the hub is in scope; elsewhere they stay hidden and inert.
  if (getScope() !== 'local') return;
  renderHero(s);
  renderSensors(s);
  renderLimits(s.limits, timeTick);
  renderT3(s.t3);
  renderProcs();
  renderStorage(s.storage, s.docker);
}

/* ---------- Fleet Scope Views & Feature Slots ---------- */

let lastScopeHtml = '';
function renderScopeSection(s) {
  const view = getActiveTab();
  const scope = getScope();
  const el = $(`sv-${view}`);
  if (!el) return;
  const html = isMulti()
    ? renderScopeView(view, scope, pcs, { snapshot: s, hostAttention: scope === 'all' ? attentionItems(s) : null })
    : '';
  const key = `${view}|${html}`;
  if (key === lastScopeHtml && el.innerHTML) return;
  lastScopeHtml = key;
  setHtml(el, html);
}

// Optional feature modules (#54–#60): /fleet-NAME.js exporting render(root, ctx). Absent
// modules are skipped; a failing module only blanks its own root.
// Modules with one section per view name it here; history and agents tag their own parts.
const SLOT_SECTION = {
  'analytics:ai': 'analytics', 'health:machine': 'services', 'health:storage': 'repos', 'management:machine': 'maintenance',
};
const FLEET_FEATURES = ['history', 'agents', 'analytics', 'health', 'management'];
const fleetModules = new Map();
const slotRoots = new Map();

function slotRoot(name, view) {
  const key = `${name}:${view}`;
  let root = slotRoots.get(key);
  if (root) return root;
  const host = document.querySelector(`.fleet-slots[data-slots="${view}"]`);
  if (!host) return null;
  root = document.createElement('section');
  root.className = 'fleet-slot';
  root.dataset.slot = name;
  root.dataset.view = view;
  if (SLOT_SECTION[key]) root.dataset.in = SLOT_SECTION[key];
  // Keep the declared feature order regardless of load order.
  const after = FLEET_FEATURES.slice(FLEET_FEATURES.indexOf(name) + 1)
    .map((n) => slotRoots.get(`${n}:${view}`)).find(Boolean);
  host.insertBefore(root, after || null);
  slotRoots.set(key, root);
  return root;
}

function renderFleetSlots(s) {
  if (!fleetModules.size) return;
  const view = getActiveTab();
  const scope = getScope();
  const ctx = {
    snapshot: s,
    pcs: scopedPCs(pcs, scope),
    scope,
    view,
    selectPC: (id) => selectScope(id === 'all' || pcs.some((p) => p.id === id) ? id : 'all'),
  };
  for (const [name, mod] of fleetModules) {
    const root = slotRoot(name, view);
    if (!root) continue;
    try {
      const out = mod.render(root, ctx);
      if (out && typeof out.catch === 'function') out.catch((err) => slotFailed(name, root, err));
    } catch (err) {
      slotFailed(name, root, err);
    }
  }
}

function slotFailed(name, root, err) {
  console.error(`fleet-${name} render failed`, err);
  root.replaceChildren();
  root.dataset.failed = 'true';
}

for (const name of FLEET_FEATURES) {
  import(`/fleet-${name}.js`)
    .then((mod) => {
      if (typeof mod?.render !== 'function') return;
      fleetModules.set(name, mod);
      if (snap) renderFleetSlots(snap);
    })
    .catch(() => {}); // Feature not installed.
}

function setPCs(snapshot) {
  pcs = normalizePCs(snapshot);
  configurePCs(pcs);
}

function scheduleRender() {
  if (rafPending || paused) return;
  rafPending = true;
  requestAnimationFrame(renderNow);
}

function forceRenderAll() {
  for (const k of Object.keys(renderedRevs)) renderedRevs[k] = -2;
  if (snap) renderNow();
}

function applyFullState(snapshot, hist, nextRevs) {
  snap = snapshot;
  setPCs(snap);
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
  const fleetDelta = applyFleetDelta(snap, d);
  snap = {
    ...snap,
    ts: d.ts,
    pcs: fleetDelta.pcs,
    system: d.system || snap.system,
    hardware: d.hardware || snap.hardware,
    limits: d.limits ?? snap.limits,
    runners: d.runners ?? snap.runners,
    t3: d.t3 ?? snap.t3,
    processes: d.processes ?? snap.processes,
    storage: nextStorage,
    docker: d.docker ?? snap.docker,
    fleet: fleetDelta.fleet,
  };
  if (d.pcs || d.pcExtensions || d.system || d.storage || d.filesystems) setPCs(snap);
  if (d.revs) revs = { ...revs, ...d.revs };
  scheduleRender();
}

/* ---------- Interactive Actions & Controls ---------- */

/** Hub controls act on the hub only, so bring the hub into scope before running one. */
function ensureHubScope() {
  if (isMulti() && getScope() !== 'local') selectScope('local');
}

let resetAdmin = false;
const pendingResets = new Set();
fetch('/api/auth/session').then(r => r.json()).then(session => {
  resetAdmin = session.authenticated && session.role === 'admin';
  if (resetAdmin && snap?.limits) renderLimits(snap.limits, true);
}).catch(() => {});

async function useReset(ref) {
  const account = snap?.limits?.accounts?.find(a => a.resets?.some(r => r.ref === ref));
  if (!resetAdmin || !account || account.stale || pendingResets.has(ref)) return;
  const reset = account.resets.find(r => r.ref === ref);
  const ok = await confirmDialog({
    title: `Use a reset for ${account.label}?`,
    body: `${reset.description || reset.label} This spends one banked reset and cannot be undone.`,
    okLabel: 'Use reset',
  });
  if (!ok) return;
  pendingResets.add(ref);
  renderLimits(snap.limits, true);
  let outcome;
  try {
    const response = await fetch('/api/limits/redeem', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: account.id, ref }),
    });
    outcome = (await response.json()).outcome;
  } catch { /* A lost response can still mean a spent credit. */ }
  if (outcome === 'reset') return toast(`Reset used for ${account.label}. Limits will refresh shortly.`);
  if (['nothingToReset', 'unavailable', 'busy', 'noCredit', 'stale'].includes(outcome)) {
    pendingResets.delete(ref);
    renderLimits(snap.limits, true);
  }
  const messages = {
    nothingToReset: 'No usage window is eligible yet.',
    unavailable: 'Could not connect to T3.',
    busy: 'A reset is in progress for this account.',
    stale: 'This reset is no longer available. Refresh limits.',
    noCredit: 'No reset was spent. Wait for T3 to confirm availability before retrying.',
    alreadyRedeemed: 'This reset has already been used.',
  };
  toast(messages[outcome] || 'Check provider usage before trying again. This reset may already have been used.', true);
}

export async function refreshLimitsAction() {
  ensureHubScope();
  const b = $('btn-refresh-limits');
  if (b) b.disabled = true;
  try {
    const data = await (await fetch('/api/limits/refresh', { method: 'POST' })).json();
    if (data.ok && data.limits) {
      if (snap) snap.limits = data.limits;
      revs.limits += 1;
      renderLimits(data.limits, true);
      toast('AI limits refreshed');
    }
  } catch {
    toast('Refresh failed', true);
  } finally {
    if (b) b.disabled = false;
  }
}

export async function rescanStorageAction() {
  ensureHubScope();
  const b = $('btn-refresh-storage');
  if (b) b.disabled = true;
  try {
    await fetch('/api/storage/refresh', { method: 'POST' });
    toast('Storage rescan started');
  } catch {
    toast('Rescan failed', true);
  } finally {
    if (b) b.disabled = false;
  }
}

export async function runCleanupAction(dry) {
  ensureHubScope();
  if (!dry) {
    const ok = await confirmDialog({
      title: 'Run storage hygiene?',
      body: 'Removes stale caches, temp directories, and idle runner checkouts. Busy runners and Docker volumes are untouched.',
      okLabel: 'Clean now',
      danger: true,
    });
    if (!ok) return;
  }
  const banner = $('cleanup-banner');
  const btns = [$('btn-dry-cleanup'), $('btn-run-cleanup')].filter(Boolean);
  btns.forEach((b) => { b.disabled = true; });
  if (banner) {
    banner.className = 'banner';
    banner.textContent = dry ? 'Previewing reclaimable space…' : 'Cleaning…';
  }
  try {
    const data = actionsEnabled()
      ? await invokeAction('run-cleanup', dry ? { dry: true } : {})
      : await (await fetch(`/api/storage/cleanup${dry ? '?dry=1' : ''}`, { method: 'POST' })).json();
    if (!data.ok) throw new Error(data.error || 'Cleanup failed');
    const r = data.result;
    const msg = r.dryRun
      ? `Reclaimable: ${r.freedMB} MB (${r.actionCount} items)`
      : `Freed ${r.freedMB} MB (${r.actionCount} items)`;
    if (banner) {
      banner.className = 'banner ok';
      banner.textContent = msg;
    }
    toast(msg);
  } catch (err) {
    if (banner) {
      banner.className = 'banner bad';
      banner.textContent = err.message;
    }
    toast(err.message, true);
  } finally {
    btns.forEach((b) => { b.disabled = false; });
  }
}

// Button listeners
$('btn-live')?.addEventListener('click', togglePause);
$('btn-top-live')?.addEventListener('click', togglePause);
$('btn-host-info')?.addEventListener('click', inspectHost);
$('btn-mobile-host')?.addEventListener('click', inspectHost);
$('btn-inspector-close')?.addEventListener('click', () => $('inspector-sheet')?.close());
for (const id of ['scope-sheet', 'more-sheet']) {
  const sheet = $(id);
  // Capture: the menu closes before the chosen item opens its own dialog.
  sheet?.addEventListener('click', (e) => {
    if (e.target === sheet || e.target.closest('[data-close-sheet]') || (id === 'more-sheet' && e.target.closest('button'))) sheet.close();
  }, true);
}
$('btn-more')?.addEventListener('click', () => $('more-sheet')?.showModal());

// Rows that open something behave like buttons from the keyboard.
document.addEventListener('keydown', (e) => {
  if ((e.key !== 'Enter' && e.key !== ' ') || !e.target.matches?.('[role="button"][data-k]')) return;
  e.preventDefault();
  e.target.click();
});

$('inspector-sheet')?.addEventListener('click', (e) => { if (e.target === $('inspector-sheet')) $('inspector-sheet').close(); });

$('btn-refresh-limits')?.addEventListener('click', refreshLimitsAction);
$('btn-refresh-storage')?.addEventListener('click', rescanStorageAction);
$('btn-dry-cleanup')?.addEventListener('click', () => runCleanupAction(true));
$('btn-run-cleanup')?.addEventListener('click', () => runCleanupAction(false));

// Left / Used segmented mode (synced between Overview & AI views)
document.addEventListener('click', (e) => {
  const modeBtn = e.target.closest?.('[data-limits-mode] button[data-mode]');
  if (modeBtn) {
    setPref('limitsMode', modeBtn.dataset.mode);
    return;
  }
  const resetButton = e.target.closest?.('[data-reset]');
  if (resetButton) return void useReset(resetButton.dataset.reset);
  const pinBtn = e.target.closest?.('[data-pin-acct]');
  if (pinBtn) {
    e.stopPropagation();
    togglePinAccount(pinBtn.dataset.pinAcct);
    return;
  }
  const acctEl = e.target.closest?.('[data-acct]');
  if (acctEl) {
    inspectAccount(acctEl.dataset.acct);
    return;
  }
  const agEl = e.target.closest?.('[data-agent-idx]');
  if (agEl) {
    inspectAgent(Number(agEl.dataset.agentIdx));
    return;
  }
  const restartBtn = e.target.closest?.('[data-restart-unit]');
  if (restartBtn) {
    e.stopPropagation();
    restartRunner(restartBtn.dataset.restartUnit, restartBtn.dataset.restartName);
    return;
  }
  const runnerEl = e.target.closest?.('[data-runner]');
  if (runnerEl) {
    inspectRunner(runnerEl.dataset.runner);
    return;
  }
  const stopBtn = e.target.closest?.('[data-stop-pid]');
  if (stopBtn) {
    e.stopPropagation();
    stopProcess(Number(stopBtn.dataset.stopPid), stopBtn.dataset.stopComm);
    return;
  }
  const procEl = e.target.closest?.('.proc[data-proc-pid]');
  if (procEl && !e.target.closest('button')) {
    const pid = Number(procEl.dataset.procPid);
    expandedProcPid = expandedProcPid === pid ? null : pid;
    renderProcs(true);
  }
});

// Filters
$('ov-limits-filter')?.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-f]');
  if (!b) return;
  ovLimitsFilter = b.dataset.f;
  for (const el of document.querySelectorAll('#ov-limits-filter button')) press(el, el === b);
  if (snap?.limits) renderLimits(snap.limits, true);
});

$('ai-search')?.addEventListener('input', (e) => {
  aiQuery = e.target.value;
  if (snap?.limits) renderLimits(snap.limits, true);
});

$('ai-providers')?.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-prov]');
  if (!b) return;
  aiProvider = b.dataset.prov;
  if (snap?.limits) renderLimits(snap.limits, true);
});

$('ai-sort')?.addEventListener('change', (e) => {
  aiSort = e.target.value;
  if (snap?.limits) renderLimits(snap.limits, true);
});

$('runners-filter')?.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-f]');
  if (!b) return;
  runnersFilter = b.dataset.f;
  for (const el of document.querySelectorAll('#runners-filter button')) press(el, el === b);
  if (snap?.runners) renderRunners(snap.runners, true);
});

for (const [id, mode] of [['tab-cpu', 'cpu'], ['tab-mem', 'mem']]) {
  $(id)?.addEventListener('click', () => {
    procMode = mode;
    press($('tab-cpu'), mode === 'cpu');
    press($('tab-mem'), mode === 'mem');
    renderProcs(true);
  });
}

$('proc-search')?.addEventListener('input', (e) => {
  procQuery = e.target.value;
  renderProcs(true);
});

$('dir-filter')?.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-dcat]');
  if (!b) return;
  dirCategory = b.dataset.dcat;
  if (snap) renderStorage(snap.storage, snap.docker, true);
});

// React to preferences, tab switches, forecasts, and actions availability
subscribePrefs((_, key) => {
  if (key === 'widgets' || key === 'reset') applyOverviewLayout();
  forceRenderAll();
});

window.addEventListener('apm:tab', () => forceRenderAll());
window.addEventListener('apm:forecasts', () => {
  if (!snap) return;
  renderLimits(snap.limits, true);
  renderStorage(snap.storage, snap.docker, true);
});
onActionsReady(() => forceRenderAll());

/* ---------- SSE Connection & Reconnection ---------- */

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

async function checkSignIn() {
  try {
    const res = await fetch('/api/health', { cache: 'no-store', redirect: 'manual' });
    $('btn-reauth')?.classList.toggle('hidden', res.type !== 'opaqueredirect');
  } catch {}
}
$('btn-reauth')?.addEventListener('click', () => location.reload());

function connect() {
  stream?.close();
  if (initFallbackTimer) clearTimeout(initFallbackTimer);

  let gotInit = false;
  initFallbackTimer = setTimeout(() => {
    if (!gotInit && !snap) fetchOnce();
  }, 1500);

  const es = (stream = new EventSource('/api/stream'));
  es.addEventListener('open', () => {
    streamStatus = 'live';
    updateLiveIndicator();
    $('btn-reauth')?.classList.add('hidden');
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
    streamStatus = 'off';
    updateLiveIndicator();
    checkSignIn();
  });
}

applyOverviewLayout();
updateLiveIndicator();
connect();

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
