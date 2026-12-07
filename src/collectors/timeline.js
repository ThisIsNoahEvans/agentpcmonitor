// Agent run timeline: folds T3 runs and pending requests into per-thread intervals,
// and keeps a small persisted CPU/RAM sample so load can be overlaid on them.
import { collectTimelineRows } from './agentEvents.js';
import { readJson, writeJson } from '../notify/store.js';

const SAMPLE_FILE = 'load-samples.json';
const SAMPLE_EVERY_MS = 60_000;
const KEEP_MS = 7 * 86_400_000;
const FLUSH_EVERY_MS = 5 * 60_000;
const MAX_LANES = 60;
const MAX_POINTS = 360;

const ACTIVE = new Set(['preparing', 'running']);
const OUTCOME = { completed: 'finished', failed: 'failed' };

// Pure: rows -> { lanes, concurrency, stats }. Times are epoch ms. Open runs/requests end at `now`.
export function foldTimeline({ runs = [], requests = [] }, { from, to, now = to, maxLanes = MAX_LANES } = {}) {
  const clip = (a, b) => [Math.max(a, from), Math.min(b, to)];
  const lanes = new Map();
  const lane = (id, title, project) => {
    if (!lanes.has(id)) lanes.set(id, { id, title: title || 'Untitled', project: project || '', intervals: [] });
    return lanes.get(id);
  };
  const running = [];
  const waits = [];
  let longestWait = 0;

  for (const r of runs) {
    const start = Date.parse(r.start);
    if (!Number.isFinite(start)) continue;
    const open = !r.end || ACTIVE.has(r.status);
    const end = open ? now : Date.parse(r.end);
    if (!(end >= start)) continue;
    const [a, b] = clip(start, end);
    if (b <= a) continue;
    const state = open ? 'running' : OUTCOME[r.status] || 'cancelled';
    lane(r.thread, r.title, r.project).intervals.push({ state, start: a, end: b, status: r.status });
    running.push([a, b]);
  }
  for (const q of requests) {
    const start = Date.parse(q.start);
    if (!Number.isFinite(start) || !lanes.has(q.thread)) continue;
    const end = q.end ? Date.parse(q.end) : now;
    const [a, b] = clip(start, end);
    if (b <= a) continue;
    lanes.get(q.thread).intervals.push({ state: 'waiting', start: a, end: b, kind: q.kind });
    waits.push([a, b]);
    longestWait = Math.max(longestWait, end - start);
  }

  // Concurrency step function from run starts/ends (+1 before -1 at ties is irrelevant: ends sort first).
  const edges = running.flatMap(([a, b]) => [[a, 1], [b, -1]]).sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const concurrency = [];
  let n = 0;
  let peak = 0;
  for (const [t, d] of edges) {
    n += d;
    peak = Math.max(peak, n);
    const last = concurrency[concurrency.length - 1];
    if (last && last[0] === t) last[1] = n;
    else concurrency.push([t, n]);
  }

  const sorted = [...lanes.values()].sort((x, y) => y.intervals.at(-1).end - x.intervals.at(-1).end);
  const kept = sorted.slice(0, maxLanes);
  for (const l of kept) l.intervals.sort((x, y) => x.start - y.start);
  return {
    from,
    to,
    lanes: kept.sort((x, y) => x.intervals[0].start - y.intervals[0].start),
    laneCount: lanes.size,
    concurrency,
    stats: {
      peakConcurrency: peak,
      runs: running.length,
      waitingMs: waits.reduce((s, [a, b]) => s + (b - a), 0),
      longestWaitMs: longestWait,
    },
  };
}

// Average samples into at most `max` buckets.
export function downsample(samples, from, to, max = MAX_POINTS) {
  const inRange = samples.filter((s) => s[0] >= from && s[0] <= to);
  if (inRange.length <= max) return inRange;
  const size = (to - from) / max;
  const buckets = new Map();
  for (const [t, cpu, mem] of inRange) {
    const k = Math.floor((t - from) / size);
    const b = buckets.get(k) || { t: 0, cpu: 0, mem: 0, n: 0 };
    b.t += t; b.cpu += cpu; b.mem += mem; b.n++;
    buckets.set(k, b);
  }
  return [...buckets.values()].map((b) => [Math.round(b.t / b.n), +(b.cpu / b.n).toFixed(1), +(b.mem / b.n).toFixed(1)]);
}

let samples = [];
let loaded = null;
let lastSample = 0;
let lastFlush = 0;

const load = () => (loaded ??= readJson(SAMPLE_FILE, []).then((s) => {
  if (Array.isArray(s)) samples = [...s.filter((x) => Array.isArray(x) && x.length === 3), ...samples].sort((a, b) => a[0] - b[0]);
}));

export function recordLoad(snapshot, now = Date.now()) {
  const cpu = snapshot?.system?.cpu?.usagePct;
  const mem = snapshot?.system?.memory?.usedPct;
  if (now - lastSample < SAMPLE_EVERY_MS || !Number.isFinite(cpu) || !Number.isFinite(mem)) return;
  lastSample = now;
  load().then(() => {
    samples.push([now, +cpu.toFixed(1), +mem.toFixed(1)]);
    const cutoff = now - KEEP_MS;
    if (samples[0][0] < cutoff) samples = samples.filter((s) => s[0] >= cutoff);
    if (now - lastFlush >= FLUSH_EVERY_MS) {
      lastFlush = now;
      writeJson(SAMPLE_FILE, samples);
    }
  });
}

export async function getTimeline(rangeMs, now = Date.now()) {
  const from = now - rangeMs;
  const [rows] = await Promise.all([collectTimelineRows(new Date(from).toISOString(), new Date(now).toISOString()), load()]);
  return { ...foldTimeline(rows, { from, to: now, now }), load: downsample(samples, from, now) };
}
