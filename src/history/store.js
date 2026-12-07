// Tiered, downsampled metrics history kept in small NDJSON files (one per tier).
// Each tier averages the incoming samples into fixed buckets and appends one line
// per finished bucket. A file is rewritten (atomic rename) once it holds 1.5x its
// capacity, so size is bounded: ~capacity*1.5 lines per tier, never more.
import fs from 'node:fs/promises';
import path from 'node:path';

export const METRICS = [
  'cpu', 'mem', 'swap', 'gpu', 'gpuMem', 'gpuTemp', 'cpuTemp',
  'disk', 'rx', 'tx', 'diskRead', 'diskWrite', 'agents',
];

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export const RANGES = { '1h': HOUR, '24h': DAY, '7d': 7 * DAY, '30d': 30 * DAY };

export function tierConfig(env = process.env) {
  const num = (v, d, min, max) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= min ? Math.min(n, max) : d;
  };
  return [
    { name: 'fine', stepMs: 5_000, retentionMs: num(env.APM_HISTORY_FINE_HOURS, 1, 1, 24) * HOUR },
    { name: 'medium', stepMs: MIN, retentionMs: num(env.APM_HISTORY_MEDIUM_HOURS, 24, 1, 24 * 14) * HOUR },
    { name: 'coarse', stepMs: 15 * MIN, retentionMs: num(env.APM_HISTORY_COARSE_DAYS, 30, 1, 365) * DAY },
  ];
}

const round = (v) => Math.round(v * 100) / 100;

/** Parse NDJSON text, dropping blank, truncated or malformed lines. */
export function parseLines(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const p = JSON.parse(line);
      if (p && Number.isFinite(p.t)) out.push(p);
    } catch {
      // torn write or corruption: skip just this line
    }
  }
  return out;
}

export function createHistory({ dir, tiers = tierConfig(), now = () => Date.now() } = {}) {
  const state = tiers.map((cfg) => ({
    ...cfg,
    capacity: Math.ceil(cfg.retentionMs / cfg.stepMs),
    file: path.join(dir, `history-${cfg.name}.ndjson`),
    points: [],
    lines: 0,
    bucket: null,
    acc: null,
  }));
  let queue = Promise.resolve();
  const enqueue = (fn) => {
    queue = queue.then(fn).catch((err) => console.error(`[history] ${err.message}`));
    return queue;
  };

  async function load() {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const cutoff = now();
    for (const t of state) {
      let text = '';
      try {
        text = await fs.readFile(t.file, 'utf8');
      } catch (err) {
        if (err.code !== 'ENOENT') console.error(`[history] could not read ${t.name}: ${err.message}`);
      }
      const parsed = parseLines(text).sort((a, b) => a.t - b.t);
      t.lines = text ? text.split('\n').filter(Boolean).length : 0;
      t.points = parsed.filter((p) => p.t > cutoff - t.retentionMs && p.t <= cutoff + t.stepMs);
      // Rewrite immediately when the file had garbage or expired points, so it self-heals.
      if (t.lines !== t.points.length) await rewrite(t);
    }
  }

  async function rewrite(t) {
    t.points = t.points.slice(-t.capacity);
    const body = t.points.map((p) => JSON.stringify(p)).join('\n');
    await fs.writeFile(`${t.file}.tmp`, body ? `${body}\n` : '', { mode: 0o600 });
    await fs.rename(`${t.file}.tmp`, t.file);
    t.lines = t.points.length;
  }

  function flush(t) {
    if (!t.acc) return;
    const point = { t: t.bucket };
    for (const m of METRICS) {
      const a = t.acc[m];
      if (a && a.n) point[m] = round(a.sum / a.n);
    }
    t.acc = null;
    t.points.push(point);
    if (t.points.length > t.capacity * 1.5) t.points = t.points.slice(-t.capacity);
    enqueue(async () => {
      if (t.lines + 1 > t.capacity * 1.5) return rewrite(t);
      await fs.appendFile(t.file, `${JSON.stringify(point)}\n`, { mode: 0o600 });
      t.lines += 1;
    });
  }

  /** Feed one raw sample: { cpu, mem, ... } where null/undefined values are skipped. */
  function record(sample, ts = now()) {
    for (const t of state) {
      const bucket = Math.floor(ts / t.stepMs) * t.stepMs;
      if (t.bucket !== bucket) {
        flush(t);
        t.bucket = bucket;
      }
      t.acc ||= {};
      for (const m of METRICS) {
        const v = sample[m];
        if (typeof v !== 'number' || !Number.isFinite(v)) continue;
        const a = (t.acc[m] ||= { sum: 0, n: 0 });
        a.sum += v;
        a.n += 1;
      }
    }
  }

  /** Points for one metric over a range, from the finest tier that covers it. */
  function query(metric, range) {
    if (!METRICS.includes(metric)) throw new Error(`unknown metric: ${metric}`);
    const span = RANGES[range];
    if (!span) throw new Error(`unknown range: ${range}`);
    const t = state.find((s) => s.retentionMs >= span) || state[state.length - 1];
    const since = now() - span;
    const points = [];
    for (const p of t.points) {
      if (p.t >= since && typeof p[metric] === 'number') points.push([p.t, p[metric]]);
    }
    return { metric, range, stepMs: t.stepMs, points };
  }

  const drain = () => queue;
  const sizeBoundBytes = () => state.reduce((n, t) => n + Math.ceil(t.capacity * 1.5) * 220, 0);
  return { load, record, query, drain, sizeBoundBytes, tiers: state };
}
