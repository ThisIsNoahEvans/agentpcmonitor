// What is worth a notification. Pure functions over a telemetry snapshot.
//
// Conditions are ongoing states: they fire once after holding for `holdSec`, and
// not again until `clear` has been seen. Events happen once, identified by `id`.

import { thresholdFor } from './thresholds.js';
import { budgetConditions } from '../collectors/usageCore.js';

export const CATEGORIES = [
  { id: 'agent-input', label: 'Agent needs you', hint: 'Approvals and questions waiting in T3 Code' },
  { id: 'agent-health', label: 'Agent health', hint: 'Hung runs, runaway CPU or memory, process pile-ups' },
  { id: 'agent-done', label: 'Agent finished or failed', hint: 'Runs over 2 minutes, any failure, scheduled task errors' },
  { id: 'limits', label: 'AI limits', hint: 'Nearly used up, reached, available again, sign-in problems, token budgets' },
  { id: 'runners', label: 'GitHub runners', hint: 'Failed jobs, runner down, offline or restarting' },
  { id: 'system', label: 'System', hint: 'Memory, load, temperatures, T3 Code down, restarts' },
  { id: 'storage', label: 'Storage', hint: 'Disks filling up, drive wear and SMART errors' },
  { id: 'docker', label: 'Docker', hint: 'Unhealthy or crash-looping containers, daemon down' },
  { id: 'digest', label: 'Daily digest', hint: 'One summary of the last 24 hours', optIn: true },
];

import { forecastConditions } from './forecastRules.js';
import { smartConditions } from './smartRules.js';

const pct = (v) => `${Math.round(v)}%`;
const gb = (b) => `${(b / 1024 ** 3).toFixed(1)} GB`;

// Raise at or above `high`, clear below `low`. Unknown readings give no condition.
function threshold(out, value, { high, low, ...rest }) {
  if (!Number.isFinite(value)) return;
  ({ high, low } = thresholdFor(rest.key, { high, low })); // user overrides
  out.push({ ...rest, raise: value >= high, clear: value < low });
}

function systemConditions(s, out) {
  const { cpu, memory } = s.system;
  threshold(out, memory.usedPct, {
    key: 'mem', category: 'system', high: 92, low: 85, holdSec: 120, urgent: true,
    title: 'Memory nearly full', body: `${pct(memory.usedPct)} used, ${gb(memory.available)} left`,
  });
  threshold(out, memory.swapPct, {
    key: 'swap', category: 'system', high: 80, low: 65, holdSec: 300,
    title: 'Swap filling up', body: `${pct(memory.swapPct)} of swap in use`,
  });
  threshold(out, cpu.usagePct, {
    key: 'cpu-load', category: 'system', high: 95, low: 70, holdSec: 900,
    title: 'CPU pegged for 15 minutes', body: `Load ${cpu.loadAvg.join(' / ')}`,
  });

  const sensors = s.hardware.sensors || [];
  const cpuTemp = (sensors.find((x) => x.chip === 'CPU' && x.label === 'Tctl') || sensors.find((x) => x.chip === 'CPU'))?.tempC;
  // Ryzen 7000 runs up to 95°C by design, so only sustained time there matters.
  threshold(out, cpuTemp, {
    key: 'cpu-temp', category: 'system', high: 95, low: 85, holdSec: 300, urgent: true,
    title: 'CPU running hot', body: `${cpuTemp}°C for 5 minutes`,
  });
  for (const x of sensors.filter((x) => x.chip.startsWith('nvme') && x.label === 'Composite')) {
    threshold(out, x.tempC, {
      key: `temp:${x.chip}`, category: 'system', high: 75, low: 65, holdSec: 120, urgent: true,
      title: 'NVMe drive running hot', body: `${x.chip} at ${x.tempC}°C`,
    });
  }
  if (s.hardware.gpu?.available) {
    threshold(out, s.hardware.gpu.tempC, {
      key: 'gpu-temp', category: 'system', high: 85, low: 75, holdSec: 120, urgent: true,
      title: 'GPU running hot', body: `${s.hardware.gpu.tempC}°C`,
    });
  }

  const t3Service = process.env.T3_SERVICE_NAME || 't3code.service';
  const t3 = s.t3.service;
  out.push({
    key: 't3-down', category: 'system', raise: !t3.active, clear: t3.active, holdSec: 60, urgent: true,
    title: 'T3 Code is down', body: `${t3Service} is ${t3.state}`,
    recovery: { title: 'T3 Code is back', body: `${t3Service} is running again` },
  });
}

function storageConditions(s, out) {
  for (const f of s.storage.filesystems) {
    if (!f.filesystem.startsWith('/dev/')) continue;
    const body = `${f.mount} is ${pct(f.usedPct)} full, ${gb(f.availBytes)} free`;
    threshold(out, f.usedPct, {
      key: `disk:${f.mount}`, category: 'storage', high: 90, low: 87, holdSec: 60,
      title: 'Disk filling up', body,
    });
    threshold(out, f.usedPct, {
      key: `disk-critical:${f.mount}`, category: 'storage', high: 96, low: 93, holdSec: 30, urgent: true,
      title: 'Disk almost full', body,
    });
  }
}

function limitConditions(s, out, now = Date.now()) {
  for (const a of s.limits?.accounts || []) {
    const name = a.subtitle ? `${a.label} (${a.subtitle})` : a.label;
    const authBroken = Boolean(a.stale && a.note && /HTTP 40[13]|missing credentials|signing in/.test(a.note));
    out.push({
      key: `limit-auth:${a.id}`, category: 'limits', raise: authBroken, clear: !a.stale, holdSec: 900,
      title: `${name} needs signing in`, body: `Usage check failing: ${a.note}`,
    });
    if (!a.updatedAt) continue;

    for (const reset of a.stale || a.resetUnverified ? [] : a.resets || []) {
      const left = Date.parse(reset.expiresAt) - now;
      if (reset.expiresAt && !(left > 0)) continue;
      const expiring = left <= 24 * 3600_000;
      out.push({
        key: `banked:${reset.ref}:${expiring ? 'expiry' : 'available'}`,
        category: 'limits', raise: true, holdSec: 0,
        title: `${name} has a reset ${expiring ? 'expiring within 24 hours' : 'available'}`,
        body: `${reset.label} × ${reset.availableCount}${reset.expiresAt ? ' · expires ' + reset.expiresAt : ''}`,
      });
    }
    const windows = [
      ['session', a.sessionLabel || '5-hour', a.sessionUsedPct, a.sessionResetsAt],
      ['weekly', a.weeklyLabel || 'weekly', a.weeklyUsedPct, a.weeklyResetsAt],
    ];
    const full = windows.filter(([, , used]) => used >= 100);
    const reached = Boolean(a.limitReached) || full.length > 0;
    out.push({
      key: `limit:${a.id}`, category: 'limits', raise: reached, clear: !reached, holdSec: 0,
      title: `${name} hit its limit`,
      body: full.length ? full.map(([, label, , resets]) => `${label} limit used up${resetText(resets)}`).join('; ') : 'Requests are being refused',
      recovery: { title: `${name} is available again`, body: 'Its usage limit has reset' },
    });
    for (const [id, label, used, resets] of windows) {
      if (!Number.isFinite(used)) continue;
      out.push({
        key: `limit-near:${a.id}:${id}`, category: 'limits', raise: used >= 90 && used < 100, clear: used < 85, holdSec: 0,
        title: `${name} at ${pct(used)}`, body: `${label} limit nearly used up${resetText(resets)}`,
      });
    }
  }
}

function resetText(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const when = new Date(t).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' });
  return `, resets ${when}`;
}

function runnerConditions(s, out) {
  for (const r of s.runners?.runners || []) {
    out.push({
      key: `runner-down:${r.name}`, category: 'runners', raise: r.state === 'down', clear: r.state !== 'down', holdSec: 60, urgent: true,
      title: `Runner ${r.name} is down`, body: `Service is ${r.service.activeState} (${r.service.subState})`,
      recovery: { title: `Runner ${r.name} is back`, body: 'It is no longer failing' },
    });
    if (r.github) {
      out.push({
        key: `runner-offline:${r.name}`, category: 'runners', raise: r.github.offline, clear: !r.github.offline, holdSec: 60,
        title: `Runner ${r.name} is offline on GitHub`, body: 'The service is running but GitHub cannot see it',
      });
    }
  }
}

function dockerConditions(s, out, { dockerSeen }) {
  const d = s.docker;
  if (!d) return;
  if (dockerSeen) {
    out.push({
      key: 'docker-down', category: 'docker', raise: !d.available, clear: d.available, holdSec: 120,
      title: 'Docker is not responding', body: '`docker ps` is failing',
    });
  }
  for (const c of d.problems || []) {
    out.push({
      key: `container:${c.name}`, category: 'docker', raise: true, clear: false, holdSec: 120,
      title: `Container ${c.name} is ${c.state === 'restarting' ? 'crash-looping' : 'unhealthy'}`, body: `${c.image} · ${c.status}`,
    });
  }
}

const RUNAWAY_TITLE = { cpu: 'Agent using too much CPU', rss: 'Agent using too much memory', procs: 'Agent is spawning processes' };

function agentHealthConditions(s, out) {
  const h = s.t3?.health;
  if (!h) return;
  for (const r of h.stuck) {
    out.push({
      key: `stuck:${r.id}`, category: 'agent-health', raise: true, clear: false, holdSec: 0, absentClears: true,
      title: 'Agent looks stuck', body: `${[r.project, r.title].filter(Boolean).join(' · ')} — no activity for ${r.idleMin}m`,
    });
  }
  for (const r of h.runaway) {
    out.push({
      key: `runaway:${r.pid}:${r.kind}`, category: 'agent-health', raise: true, clear: false, holdSec: 0, absentClears: true, urgent: r.kind !== 'cpu',
      title: RUNAWAY_TITLE[r.kind], body: `${r.workspace} — ${r.detail}`,
    });
  }
}

export function evaluateConditions(snapshot, context = {}) {
  const out = [];
  systemConditions(snapshot, out);
  storageConditions(snapshot, out);
  smartConditions(snapshot, out);
  forecastConditions(snapshot, out);
  limitConditions(snapshot, out, context.now);
  out.push(...budgetConditions(snapshot.usage, snapshot.usage?.budgets));
  runnerConditions(snapshot, out);
  dockerConditions(snapshot, out, context);
  agentHealthConditions(snapshot, out);
  return out;
}

// Failed CI jobs from the runner diagnostics.
export function runnerEvents(snapshot) {
  const out = [];
  for (const r of snapshot.runners?.runners || []) {
    const job = r.lastJob;
    if (!job || job.result.toLowerCase() !== 'failed') continue;
    out.push({
      id: `job:${r.name}:${job.finishedAt}`, at: job.finishedAt, category: 'runners',
      title: `CI job failed: ${job.name}`, body: `${r.repo || 'GitHub'} on ${r.name}`,
    });
  }
  return out;
}
