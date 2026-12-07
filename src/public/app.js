const $ = (id) => document.getElementById(id);

let historyPoints = [];
let latestSnapshot = null;
let procMode = 'cpu';

function fmtBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

function fmtRate(bps) {
  if (!Number.isFinite(bps) || bps < 1024) return `${Math.round(bps || 0)} B/s`;
  return `${fmtBytes(bps)}/s`;
}

function fmtUptime(sec) {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function barColorClass(pct) {
  if (pct >= 85) return 'bar-red';
  if (pct >= 70) return 'bar-amber';
  return 'bar-cyan';
}

function renderSparkline(svgEl, values, color, maxVal = 100) {
  const w = 240;
  const h = 54;
  if (!values.length) {
    svgEl.innerHTML = '';
    return;
  }
  const n = values.length;
  const pts = values.map((v, i) => {
    const x = n === 1 ? w : (i / (n - 1)) * w;
    const clamped = Math.max(0, Math.min(maxVal, v || 0));
    const y = h - 3 - (clamped / maxVal) * (h - 6);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const line = pts.join(' ');
  const area = `0,${h} ${line} ${w},${h}`;
  svgEl.innerHTML = `
    <polygon points="${area}" fill="${color}" fill-opacity="0.16" />
    <polyline points="${line}" fill="none" stroke="${color}" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" />
  `;
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderProcesses() {
  if (!latestSnapshot) return;
  const list = procMode === 'cpu' ? latestSnapshot.processes.topCpu : latestSnapshot.processes.topMem;
  const body = $('procs-body');
  if (!list || !list.length) {
    body.innerHTML = '<tr><td colspan="5" class="empty">No process data</td></tr>';
    return;
  }
  body.innerHTML = list
    .map(
      (p) => `
      <tr>
        <td class="num">${p.pid}</td>
        <td>
          <strong>${escapeHtml(p.comm)}</strong>
          <span class="proc-cmd" title="${escapeHtml(p.cmd)}">${escapeHtml(p.cmd)}</span>
        </td>
        <td>${escapeHtml(p.user)}</td>
        <td class="num">${p.cpuPct.toFixed(1)}%</td>
        <td class="num">${fmtBytes(p.rssBytes)}</td>
      </tr>`
    )
    .join('');
}

function fmtRelative(iso) {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}

function renderRunners(runnersData) {
  const pill = $('runners-pill');
  const meta = $('runners-meta');
  const countBadge = $('runners-count-badge');
  const workBadge = $('runners-work-badge');
  const alertsEl = $('runners-alerts');
  const body = $('runners-body');

  if (!runnersData || !runnersData.runners) {
    pill.textContent = 'Runners: —';
    pill.className = 'pill pill-muted';
    return;
  }

  const { runners, summary, alerts } = runnersData;
  const hasError = alerts.some((a) => a.severity === 'error');
  const hasWarn = alerts.some((a) => a.severity === 'warn');

  if (summary.total === 0) {
    pill.textContent = 'Runners: none';
    pill.className = 'pill pill-muted';
  } else {
    pill.textContent = `Runners: ${summary.active}/${summary.total} · ${summary.busy} busy`;
    pill.className = `pill ${hasError ? 'pill-err' : hasWarn ? 'pill-warn' : 'pill-ok'}`;
  }

  countBadge.textContent = `${summary.active}/${summary.total} active`;
  workBadge.textContent = `_work ${fmtBytes(summary.totalWorkBytes)}`;
  meta.textContent =
    summary.total > 0
      ? `${summary.busy} busy · ${summary.total - summary.busy} idle · auto-discovered from ~/actions-runner/*/.runner`
      : 'No runners found in ~/actions-runner/*/.runner';

  if (alerts.length > 0) {
    alertsEl.classList.remove('hidden');
    alertsEl.innerHTML = alerts
      .map(
        (a) =>
          `<div class="banner ${a.severity === 'error' ? 'error' : 'warn'}">${escapeHtml(a.message)}</div>`
      )
      .join('');
  } else {
    alertsEl.classList.add('hidden');
    alertsEl.innerHTML = '';
  }

  if (!runners.length) {
    body.innerHTML = '<tr><td colspan="6" class="empty">No self-hosted runners configured</td></tr>';
    return;
  }

  body.innerHTML = runners
    .map((r) => {
      const svcTag = r.service.active
        ? `<span class="state-tag state-ok">active</span>`
        : `<span class="state-tag state-err">${escapeHtml(r.service.activeState)}</span>`;
      const restartNote =
        r.service.nRestarts > 0 || r.journalErrorCount > 0
          ? `<span class="job-sub warn-text">${r.service.nRestarts} restarts · ${r.journalErrorCount} err(24h)</span>`
          : `<span class="job-sub">0 restarts</span>`;

      const busyTag = r.busy
        ? `<span class="state-tag state-busy">busy</span>`
        : `<span class="state-tag state-idle">idle</span>`;
      const ghNote = r.github
        ? `<span class="job-sub">GH: ${escapeHtml(r.github.status)}${r.github.busy ? ' · busy' : ''}</span>`
        : '';

      let jobCell = '<span class="job-sub">No jobs logged yet</span>';
      if (r.busy && r.currentJob) {
        const lastNote = r.lastJob
          ? `Last: ${r.lastJob.name} (${r.lastJob.result}, ${fmtRelative(r.lastJob.finishedAt)})`
          : '';
        jobCell = `<strong>${escapeHtml(r.currentJob)}</strong><span class="job-sub">${escapeHtml(lastNote)}</span>`;
      } else if (r.lastJob) {
        const resClass = r.lastJob.result.toLowerCase() === 'succeeded' ? '' : 'warn-text';
        jobCell = `<span>${escapeHtml(r.lastJob.name)}</span><span class="job-sub ${resClass}">${escapeHtml(r.lastJob.result)} · ${fmtRelative(r.lastJob.finishedAt)}${r.recentFailures > 0 ? ` · ${r.recentFailures} failed` : ''}</span>`;
      }

      const workClass = r.workWarn ? 'num warn-text' : 'num';

      return `
        <tr>
          <td>
            <strong>${escapeHtml(r.name)}</strong>
            <span class="job-sub mono">${escapeHtml(r.scopeKind === 'org' ? `org: ${r.repo}` : (r.repo || r.agentName))}</span>
          </td>
          <td>${svcTag}${restartNote}</td>
          <td>${busyTag}${ghNote}</td>
          <td>${jobCell}</td>
          <td class="${workClass}">${fmtBytes(r.workBytes)}</td>
          <td class="num">${fmtBytes(r.service.memoryBytes)}</td>
        </tr>`;
    })
    .join('');
}

function renderDocker(docker) {
  const pill = $('docker-pill');
  const summary = $('docker-containers-summary');
  const dfMeta = $('docker-df-meta');
  const dfBody = $('docker-df-body');

  if (!docker || !docker.available) {
    pill.textContent = 'Docker: unavailable';
    pill.className = 'pill pill-muted';
    summary.textContent = 'daemon unavailable';
    dfMeta.textContent = '';
    dfBody.innerHTML = '<tr><td colspan="5" class="empty">Docker daemon not reachable</td></tr>';
    return;
  }

  pill.textContent = `Docker: ${docker.running} / ${docker.total}`;
  pill.className = `pill ${docker.running > 0 ? 'pill-ok' : 'pill-muted'}`;
  summary.textContent = `${docker.running} running · ${docker.total} total`;
  dfMeta.textContent = docker.dfUpdatedAt ? `updated ${new Date(docker.dfUpdatedAt).toLocaleTimeString()}` : '';

  if (!docker.df || !docker.df.length) {
    dfBody.innerHTML = '<tr><td colspan="5" class="empty">Loading docker system df…</td></tr>';
    return;
  }

  dfBody.innerHTML = docker.df
    .map(
      (row) => `
      <tr>
        <td><strong>${escapeHtml(row.type)}</strong></td>
        <td class="num">${row.totalCount}</td>
        <td class="num">${row.active}</td>
        <td class="num">${escapeHtml(row.size)}</td>
        <td class="num">${escapeHtml(row.reclaimable)}</td>
      </tr>`
    )
    .join('');
}

function fmtResetIn(iso) {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.floor((ts - Date.now()) / 1000);
  if (diffSec <= 0) return 'resetting';
  const d = Math.floor(diffSec / 86400);
  const h = Math.floor((diffSec % 86400) / 3600);
  const m = Math.floor((diffSec % 3600) / 60);
  if (d > 0) return `resets ${d}d ${h}h`;
  if (h > 0) return `resets ${h}h ${m}m`;
  return `resets ${m}m`;
}

function limitBarClass(pct) {
  if (pct == null) return 'bar-cyan';
  if (pct >= 90) return 'bar-red';
  if (pct >= 70) return 'bar-amber';
  return 'bar-green';
}

function renderLimits(limits) {
  const pill = $('limits-pill');
  const meta = $('limits-meta');
  const grid = $('limits-grid');

  if (!limits || !limits.accounts) {
    pill.textContent = 'AI Limits: —';
    pill.className = 'pill pill-muted';
    return;
  }

  const { accounts, limitedCount, updatedAt, refreshing } = limits;
  const okCount = accounts.filter((a) => a.sessionUsedPct != null || a.weeklyUsedPct != null).length;

  if (limitedCount > 0) {
    pill.textContent = `AI Limits: ${limitedCount} at cap`;
    pill.className = 'pill pill-warn';
  } else if (okCount > 0) {
    pill.textContent = `AI Limits: ${okCount}/${accounts.length} ok`;
    pill.className = 'pill pill-ok';
  } else {
    pill.textContent = 'AI Limits: checking';
    pill.className = 'pill pill-muted';
  }

  meta.textContent = refreshing
    ? 'Refreshing provider usage…'
    : updatedAt
      ? `Cached 5m · updated ${new Date(updatedAt).toLocaleTimeString()}`
      : 'Waiting for first check…';

  grid.innerHTML = accounts
    .map((a) => {
      let badge = '<span class="state-tag state-idle">checking</span>';
      if (a.limitReached) {
        badge = '<span class="state-tag state-err">limit</span>';
      } else if (a.status === 'ok') {
        badge = `<span class="state-tag state-ok">${escapeHtml(a.plan || 'ok')}</span>`;
      } else if (a.status === 'rate-limited') {
        badge = '<span class="state-tag state-warn">429</span>';
      } else if (a.status === 'error') {
        badge = '<span class="state-tag state-err">err</span>';
      }

      const meter = (label, pct, resetIso) => {
        const valText = pct == null ? '—' : `${pct}%`;
        const resetText = fmtResetIn(resetIso);
        const width = pct == null ? 0 : Math.min(100, pct);
        return `
          <div class="limit-meter">
            <div class="limit-meter-row">
              <span class="limit-meter-label">${label}</span>
              <span class="limit-meter-val">${valText}</span>
            </div>
            <div class="bar-track"><div class="bar-fill ${limitBarClass(pct)}" style="width:${width}%"></div></div>
            ${resetText ? `<span class="limit-reset">${escapeHtml(resetText)}</span>` : ''}
          </div>`;
      };

      const noteHtml = a.note
        ? `<div class="limit-note">${a.stale && a.updatedAt ? 'Cached · ' : ''}${escapeHtml(a.note)}</div>`
        : a.extraUsageEnabled
          ? '<div class="limit-note">Extra usage enabled</div>'
          : '';

      return `
        <div class="limit-card ${a.limitReached ? 'is-limited' : ''}">
          <div class="limit-head">
            <div class="limit-title">
              <span class="provider-dot dot-${escapeHtml(a.provider)}"></span>
              <span class="truncate">${escapeHtml(a.label)}${a.subtitle ? ` <span class="limit-sub">${escapeHtml(a.subtitle)}</span>` : ''}</span>
            </div>
            ${badge}
          </div>
          ${meter('5h session', a.sessionUsedPct, a.sessionResetsAt)}
          ${meter('7d weekly', a.weeklyUsedPct, a.weeklyResetsAt)}
          ${noteHtml}
        </div>`;
    })
    .join('');
}

function renderSnapshot(snap) {
  latestSnapshot = snap;
  const { system, hardware, t3, runners, docker, limits, processes, storage } = snap;

  // Header
  $('host-badge').textContent = system.host.hostname;
  const ipStr = system.host.ips.map((i) => i.address).join(', ') || 'localhost';
  $('host-sub').textContent = `${ipStr} · ${system.host.platform} · up ${fmtUptime(system.host.uptimeSec)}`;

  const t3Pill = $('t3-pill');
  t3Pill.textContent = `T3 Code: ${t3.service.active ? 'Active' : t3.service.state} · ${t3.agents.length} agent${t3.agents.length === 1 ? '' : 's'}`;
  t3Pill.className = `pill ${t3.service.active ? 'pill-ok' : 'pill-warn'}`;

  // CPU
  $('cpu-pct').textContent = `${system.cpu.usagePct.toFixed(1)}%`;
  $('cpu-freq').textContent = `${system.cpu.avgMhz} MHz`;
  $('cpu-model').textContent = system.cpu.model;
  $('cpu-load').textContent = `load ${system.cpu.loadAvg.join(' / ')}`;
  const cpuTemp = hardware.sensors.find((s) => s.chip === 'CPU' && s.label === 'Tctl') || hardware.sensors.find((s) => s.chip === 'CPU');
  $('cpu-temp').textContent = cpuTemp ? `${cpuTemp.tempC}°C` : '—';
  renderSparkline($('chart-cpu'), historyPoints.map((p) => p.cpuPct), '#38bdf8');

  // Memory
  const mem = system.memory;
  $('mem-pct').textContent = `${mem.usedPct.toFixed(1)}%`;
  $('mem-ratio').textContent = `${fmtBytes(mem.used)} / ${fmtBytes(mem.total)}`;
  $('mem-avail').textContent = `${fmtBytes(mem.available)} avail`;
  $('mem-cache').textContent = `cache ${fmtBytes(mem.cached + mem.buffers)}`;
  $('mem-shared').textContent = `tmpfs ${fmtBytes(mem.shared)}`;
  $('swap-bar').style.width = `${Math.min(100, mem.swapPct).toFixed(1)}%`;
  $('swap-text').textContent = `${fmtBytes(mem.swapUsed)} / ${fmtBytes(mem.swapTotal)}`;
  renderSparkline($('chart-mem'), historyPoints.map((p) => p.memPct), '#34d399');

  // GPU
  const gpu = hardware.gpu;
  if (gpu && gpu.available) {
    $('gpu-pct').textContent = `${gpu.utilPct ?? 0}%`;
    $('gpu-temp').textContent = gpu.tempC != null ? `${gpu.tempC}°C` : '—';
    $('gpu-power').textContent = gpu.powerDrawW != null ? `${Math.round(gpu.powerDrawW)} / ${Math.round(gpu.powerLimitW || 0)} W` : '—';
    const vramPct = gpu.memTotalMB > 0 ? (gpu.memUsedMB / gpu.memTotalMB) * 100 : 0;
    $('vram-bar').style.width = `${Math.min(100, vramPct).toFixed(1)}%`;
    $('vram-text').textContent = `${gpu.memUsedMB} / ${gpu.memTotalMB} MiB`;
    $('gpu-name').textContent = gpu.name;
    $('gpu-state').textContent = `${gpu.pstate} · fan ${gpu.fanPct ?? 0}%`;
    renderSparkline($('chart-gpu'), historyPoints.map((p) => p.gpuPct), '#a78bfa');
  } else {
    $('gpu-pct').textContent = 'N/A';
    $('gpu-name').textContent = 'No NVIDIA GPU detected';
  }

  // Storage & I/O
  const rootFs = storage.filesystems.find((f) => f.mount === '/');
  const nvmeFs =
    storage.filesystems.find((f) => f.mount === '/mnt/ubuntu-dev') ||
    storage.filesystems.find((f) => f.mount !== '/' && f.filesystem.startsWith('/dev/nvme'));
  const tmpFs = storage.filesystems.find((f) => f.mount === '/tmp');
  if (rootFs) {
    $('disk-pct').textContent = `${rootFs.usedPct.toFixed(1)}%`;
    $('disk-ratio').textContent = `${fmtBytes(rootFs.usedBytes)} / ${fmtBytes(rootFs.totalBytes)}`;
    $('disk-avail').textContent = `${fmtBytes(rootFs.availBytes)} free`;
    const bar = $('disk-bar');
    bar.style.width = `${Math.min(100, rootFs.usedPct)}%`;
    bar.className = `bar-fill ${barColorClass(rootFs.usedPct)}`;
  }
  const nvmeRow = $('nvme-row');
  if (nvmeFs && nvmeRow) {
    nvmeRow.style.display = '';
    const nvmeBar = $('nvme-bar');
    nvmeBar.style.width = `${Math.min(100, nvmeFs.usedPct)}%`;
    nvmeBar.className = `bar-fill ${barColorClass(nvmeFs.usedPct)}`;
    $('nvme-text').textContent = `${fmtBytes(nvmeFs.usedBytes)} / ${fmtBytes(nvmeFs.totalBytes)} (${nvmeFs.usedPct.toFixed(0)}%)`;
  } else if (nvmeRow) {
    nvmeRow.style.display = 'none';
  }
  $('net-io').textContent = `${fmtRate(system.network.rxBytesPerSec)} / ${fmtRate(system.network.txBytesPerSec)}`;
  $('disk-io').textContent = `${fmtRate(system.diskIo.readBytesPerSec)} / ${fmtRate(system.diskIo.writeBytesPerSec)}`;
  $('tmp-usage').textContent = tmpFs ? `/tmp ${fmtBytes(tmpFs.usedBytes)} / ${fmtBytes(tmpFs.totalBytes)}` : '/tmp —';
  $('proc-count').textContent = `${processes.totalCount} procs`;

  // AI Provider Limits, GitHub Runners & Docker
  renderLimits(limits);
  renderRunners(runners);
  renderDocker(docker);

  // T3 Code
  $('t3-service-meta').textContent = `PID ${t3.service.mainPid || '—'} · ${fmtBytes(t3.service.memoryBytes)} RAM · ${t3.service.tasks} tasks · ${t3.service.cpuTimeSec}s CPU`;
  $('agent-count-badge').textContent = `${t3.agents.length} running`;
  const agentsBody = $('agents-body');
  if (!t3.agents.length) {
    agentsBody.innerHTML = '<tr><td colspan="5" class="empty">No active agent processes right now</td></tr>';
  } else {
    agentsBody.innerHTML = t3.agents
      .map(
        (a) => `
        <tr>
          <td><span class="provider-tag provider-${escapeHtml(a.provider)}">${escapeHtml(a.provider)}</span></td>
          <td class="mono">${escapeHtml(a.model || '—')}</td>
          <td class="mono">${escapeHtml(a.workspace)}</td>
          <td class="num">${a.cpuPct.toFixed(1)}%</td>
          <td class="num">${fmtBytes(a.rssBytes)}</td>
        </tr>`
      )
      .join('');
  }

  $('wt-total').textContent = String(t3.worktrees.total);
  $('wt-chips').innerHTML = t3.worktrees.byProject.length
    ? t3.worktrees.byProject
        .map((w) => `<span class="chip">${escapeHtml(w.project)}<strong>${w.count}</strong></span>`)
        .join('')
    : '<span class="subline">No active worktrees</span>';

  // Storage filesystems & breakdown
  $('storage-scan-meta').textContent = storage.scanning
    ? 'Scanning directory sizes…'
    : storage.breakdownUpdatedAt
      ? `Last scanned ${new Date(storage.breakdownUpdatedAt).toLocaleTimeString()}`
      : 'Waiting for first scan…';

  $('fs-list').innerHTML = storage.filesystems
    .map(
      (f) => `
      <div class="fs-row">
        <div class="row-head">
          <span><strong>${escapeHtml(f.mount)}</strong> <span class="row-path">${escapeHtml(f.filesystem)} (${escapeHtml(f.type)})</span></span>
          <span class="mono">${fmtBytes(f.usedBytes)} / ${fmtBytes(f.totalBytes)} (${f.usedPct}%)</span>
        </div>
        <div class="bar-track"><div class="bar-fill ${barColorClass(f.usedPct)}" style="width:${Math.min(100, f.usedPct)}%"></div></div>
      </div>`
    )
    .join('');

  const maxDirBytes = Math.max(1, ...(storage.breakdown || []).map((d) => d.bytes));
  $('dir-breakdown').innerHTML = (storage.breakdown || []).length
    ? storage.breakdown
        .map((d) => {
          const pct = Math.max(2, (d.bytes / maxDirBytes) * 100);
          return `
          <div class="dir-row">
            <div class="row-head">
              <span>${escapeHtml(d.label)}</span>
              <span class="mono">${fmtBytes(d.bytes)}</span>
            </div>
            <div class="bar-track"><div class="bar-fill ${d.category === 'cache' ? 'bar-amber' : 'bar-purple'}" style="width:${pct.toFixed(1)}%"></div></div>
          </div>`;
        })
        .join('')
    : '<span class="subline">Calculating directory sizes…</span>';

  // Per-core CPU
  $('cores-summary').textContent = `${system.cpu.cores} threads`;
  $('cores-grid').innerHTML = system.cpu.perCorePct
    .map(
      (pct, idx) => `
      <div class="core-cell">
        <div class="core-top"><span>C${idx}</span><span>${Math.round(pct)}%</span></div>
        <div class="bar-track"><div class="bar-fill ${barColorClass(pct)}" style="width:${Math.min(100, pct)}%"></div></div>
      </div>`
    )
    .join('');

  // Sensors
  $('sensors-grid').innerHTML = hardware.sensors.length
    ? hardware.sensors
        .map(
          (s) => `
          <div class="sensor-pill">
            <span class="sensor-name">${escapeHtml(s.chip)} · ${escapeHtml(s.label)}</span>
            <span class="sensor-val">${s.tempC}°C</span>
          </div>`
        )
        .join('')
    : '<span class="subline">No lm-sensors data available</span>';

  renderProcesses();
}

// Process sort tabs
$('tab-cpu').addEventListener('click', () => {
  procMode = 'cpu';
  $('tab-cpu').classList.add('active');
  $('tab-mem').classList.remove('active');
  renderProcesses();
});

$('tab-mem').addEventListener('click', () => {
  procMode = 'mem';
  $('tab-mem').classList.add('active');
  $('tab-cpu').classList.remove('active');
  renderProcesses();
});

// Storage actions
async function triggerCleanup(dry) {
  const banner = $('cleanup-banner');
  const btns = [$('btn-dry-cleanup'), $('btn-run-cleanup')];
  btns.forEach((b) => (b.disabled = true));
  banner.className = 'banner';
  banner.textContent = dry ? 'Checking reclaimable caches…' : 'Running safe storage cleanup…';

  try {
    const res = await fetch(`/api/storage/cleanup${dry ? '?dry=1' : ''}`, { method: 'POST' });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || 'Cleanup failed');
    const r = data.result;
    banner.textContent = r.dryRun
      ? `Dry run: ${r.actionCount} safe targets would free ${r.freedMB} MB.`
      : `Cleanup complete: freed ${r.freedMB} MB across ${r.actionCount} safe targets.`;
  } catch (err) {
    banner.className = 'banner error';
    banner.textContent = `Error: ${err.message}`;
  } finally {
    btns.forEach((b) => (b.disabled = false));
  }
}

$('btn-dry-cleanup').addEventListener('click', () => triggerCleanup(true));
$('btn-run-cleanup').addEventListener('click', () => triggerCleanup(false));
$('btn-refresh-storage').addEventListener('click', async () => {
  const btn = $('btn-refresh-storage');
  btn.disabled = true;
  try {
    await fetch('/api/storage/refresh', { method: 'POST' });
  } finally {
    btn.disabled = false;
  }
});

$('btn-refresh-limits').addEventListener('click', async () => {
  const btn = $('btn-refresh-limits');
  btn.disabled = true;
  btn.textContent = 'Refreshing…';
  try {
    const res = await fetch('/api/limits/refresh', { method: 'POST' });
    const data = await res.json();
    if (data.ok && data.limits) renderLimits(data.limits);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Refresh';
  }
});

// Immediate initial fetch (doesn't wait for SSE framing) + live SSE stream
async function fetchOnce() {
  try {
    const res = await fetch('/api/stats', { cache: 'no-store' });
    if (!res.ok) return;
    const { snapshot, history } = await res.json();
    if (history && !historyPoints.length) historyPoints = history;
    if (snapshot) renderSnapshot(snapshot);
  } catch {
    // SSE reconnect will retry
  }
}

function connect() {
  fetchOnce();
  const es = new EventSource('/api/stream');
  const livePill = $('live-pill');
  const liveText = $('live-text');

  es.addEventListener('open', () => {
    livePill.classList.remove('offline');
    liveText.textContent = 'LIVE · 2s';
  });

  es.addEventListener('init', (ev) => {
    const { snapshot, history } = JSON.parse(ev.data);
    historyPoints = history || [];
    renderSnapshot(snapshot);
  });

  es.addEventListener('tick', (ev) => {
    const { snapshot, point } = JSON.parse(ev.data);
    historyPoints.push(point);
    if (historyPoints.length > 90) historyPoints.shift();
    renderSnapshot(snapshot);
  });

  es.addEventListener('error', () => {
    livePill.classList.add('offline');
    liveText.textContent = 'Reconnecting…';
  });
}

connect();
