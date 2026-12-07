// Stuck and runaway agent detection.
//  - stuck: a T3 thread is "running" but its record has not changed for a while.
//  - runaway: an agent's process tree burns CPU, holds memory, or keeps forking.
// The tracker is pure (feed it snapshots and a clock) so it can be tested with fakes.
import os from 'node:os';
import path from 'node:path';

import { expandHome } from '../env.js';

const num = (name, fallback) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && process.env[name] !== '' && process.env[name] != null ? v : fallback;
};

export function healthConfig() {
  return {
    stuckSec: num('APM_STUCK_MIN', 15) * 60,
    cpuPct: num('APM_RUNAWAY_CPU_PCT', 400),
    cpuSec: num('APM_RUNAWAY_CPU_SEC', 300),
    rssBytes: num('APM_RUNAWAY_RSS_GB', 8) * 1024 ** 3,
    rssSec: num('APM_RUNAWAY_RSS_SEC', 60),
    procs: num('APM_RUNAWAY_PROCS', 200),
    growth: num('APM_RUNAWAY_GROWTH', 100),
    growthSec: num('APM_RUNAWAY_GROWTH_SEC', 60),
  };
}

// Sum a process and all its descendants. `procs` are { pid, ppid, cpuPct, rssBytes }.
export function treeStats(rootPid, procs) {
  const kids = new Map();
  for (const p of procs) {
    if (!kids.has(p.ppid)) kids.set(p.ppid, []);
    kids.get(p.ppid).push(p);
  }
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const stats = { procs: 0, cpuPct: 0, rssBytes: 0 };
  const seen = new Set();
  const stack = [rootPid];
  while (stack.length) {
    const pid = stack.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    const p = byPid.get(pid);
    if (p) {
      stats.procs += 1;
      stats.cpuPct += p.cpuPct;
      stats.rssBytes += p.rssBytes;
    }
    for (const k of kids.get(pid) || []) stack.push(k.pid);
  }
  stats.cpuPct = Number(stats.cpuPct.toFixed(1));
  return stats;
}

export function createHealthTracker(config = healthConfig()) {
  const since = new Map(); // `${pid}:${kind}` -> first time over the threshold
  const history = new Map(); // pid -> [{ at, procs }]

  function sustained(key, over, holdSec, now) {
    if (!over) {
      since.delete(key);
      return false;
    }
    if (!since.has(key)) since.set(key, now);
    return now - since.get(key) >= holdSec * 1000;
  }

  // agents: [{ pid, tree: {procs, cpuPct, rssBytes}, ... }]
  // runs: [{ id, title, project, updatedAt }] for threads currently running.
  function update({ agents = [], runs = [], now = Date.now() }) {
    const live = new Set();
    const runaway = [];
    for (const a of agents) {
      const t = a.tree;
      if (!t) continue;
      live.add(a.pid);
      const h = history.get(a.pid) || [];
      h.push({ at: now, procs: t.procs });
      while (h.length && now - h[0].at > config.growthSec * 1000) h.shift();
      history.set(a.pid, h);

      const found = [];
      if (sustained(`${a.pid}:cpu`, t.cpuPct >= config.cpuPct, config.cpuSec, now)) {
        found.push({ kind: 'cpu', detail: `${Math.round(t.cpuPct)}% CPU across ${t.procs} processes` });
      }
      if (sustained(`${a.pid}:rss`, t.rssBytes >= config.rssBytes, config.rssSec, now)) {
        found.push({ kind: 'rss', detail: `${(t.rssBytes / 1024 ** 3).toFixed(1)} GB resident across ${t.procs} processes` });
      }
      const grown = t.procs - Math.min(...h.map((x) => x.procs));
      const spanOk = now - h[0].at >= config.growthSec * 500;
      if (t.procs >= config.procs || (spanOk && grown >= config.growth)) {
        found.push({ kind: 'procs', detail: `${t.procs} processes${grown > 0 ? `, ${grown} new in ${config.growthSec}s` : ''}` });
      }
      a.health = found.length ? { state: 'runaway', issues: found } : null;
      for (const f of found) runaway.push({ pid: a.pid, workspace: a.workspace, account: a.account || a.provider, ...f });
    }
    for (const key of [...since.keys()]) if (!live.has(Number(key.split(':')[0]))) since.delete(key);
    for (const pid of [...history.keys()]) if (!live.has(pid)) history.delete(pid);

    const stuck = [];
    for (const r of runs) {
      const idleSec = (now - Date.parse(r.updatedAt)) / 1000;
      if (Number.isFinite(idleSec) && idleSec >= config.stuckSec) {
        stuck.push({ id: r.id, title: r.title, project: r.project, idleMin: Math.floor(idleSec / 60) });
      }
    }
    return { stuck, runaway };
  }
  return { update };
}

// --- T3 database: threads whose run is "running" and when they last changed ---
let db = null;
let stmt = null;
let cache = { at: 0, runs: [] };
let warned = false;
const DB_PATH = () => expandHome(process.env.T3_STATE_DB)
  || path.join(expandHome(process.env.T3CODE_HOME) || path.join(os.homedir(), '.t3'), 'userdata', 'statev2.sqlite');

export async function collectRunningRuns(maxAgeMs = 10_000) {
  if (Date.now() - cache.at < maxAgeMs) return cache.runs;
  try {
    if (!db || !stmt) {
      const sqlite = await import('node:sqlite');
      db = new sqlite.DatabaseSync(DB_PATH(), { readOnly: true });
      stmt = db.prepare(`
        SELECT x.run_id AS id, t.title, p.title AS project, t.updated_at AS updatedAt
        FROM orchestration_v2_projection_runs x
        JOIN orchestration_v2_projection_threads t ON t.thread_id = x.thread_id
        LEFT JOIN projection_projects p ON p.project_id = t.project_id
        WHERE x.status = 'running' AND t.deleted_at IS NULL
          AND json_extract(t.payload_json, '$.lineage.parentThreadId') IS NULL`);
    }
    cache = { at: Date.now(), runs: stmt.all().map((r) => ({ ...r })) };
  } catch (err) {
    try { db?.close(); } catch {}
    db = null;
    stmt = null;
    cache = { at: Date.now(), runs: [] };
    if (!warned) console.error(`[agent health] ${err.message}`);
    warned = true;
  }
  return cache.runs;
}

const tracker = createHealthTracker();

let lastHealth = { stuck: [], runaway: [] };

// Adds `health` ({ stuck, runaway }) to the t3 section and to each runaway agent.
// Idle ticks reuse the last result because the process scan is not refreshed.
export async function annotateAgentHealth(t3, { active = true, now = Date.now() } = {}) {
  if (active) lastHealth = tracker.update({ agents: t3.agents, runs: await collectRunningRuns(), now });
  t3.health = lastHealth;
  return t3;
}
