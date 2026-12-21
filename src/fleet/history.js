import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { forecastFull } from '../forecast/math.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const STEP = 15 * MINUTE;
const RETENTION = 7 * 24 * HOUR;
const MAX_POINTS = 1024;
const MAX_PCS = 64;
const MAX_OBSERVATION_GAP = 2 * MINUTE;
const WIRE_BUDGET = 240 * 1024;
const states = new Set(['online', 'offline', 'stale', 'connecting', 'absent']);
const session = randomUUID();
const forecasts = new WeakMap();
const number = (value) => Number.isFinite(value) && value >= 0 ? value : null;
const percent = (value) => number(value) !== null && value <= 100 ? Math.round(value * 10) / 10 : null;
const ratio = (used, total) => number(used) !== null && total > 0 ? percent(100 * used / total) : null;

// Linux boot time includes suspend, whereas Node's monotonic clock does not.
export async function collect() {
  if (process.platform !== 'linux') return null;
  try {
    const [seconds] = (await fs.readFile('/proc/uptime', 'utf8')).split(' ');
    const bootMs = Number(seconds) * 1000;
    if (!Number.isFinite(bootMs)) return null;
    return { session, offsetMs: Math.round(bootMs - Number(process.hrtime.bigint() / 1_000_000n)) };
  } catch {
    return null;
  }
}

function diskReading(disk) {
  const total = number(disk?.total);
  const used = number(disk?.used);
  return total > 0 && used !== null && used <= total && typeof disk.root === 'string'
    ? { root: disk.root.slice(0, 128), total, used }
    : null;
}

function reading(pc, t, status, gap) {
  const live = status === 'online';
  return {
    t, status, gap,
    cpu: live ? percent(pc.cpu) : null,
    memory: live ? ratio(pc.memory?.used, pc.memory?.total) : null,
    disk: live ? diskReading(pc.disk) : null,
  };
}

function sleepDuration(before, after) {
  if (typeof before?.session !== 'string' || before.session !== after?.session ||
      !Number.isFinite(before.offsetMs) || !Number.isFinite(after.offsetMs)) return null;
  const duration = after.offsetMs - before.offsetMs;
  return duration >= 5000 ? duration : null;
}

function diskForecast(points) {
  const last = points.at(-1);
  if (!last?.disk) return { status: 'unavailable' };
  const cached = forecasts.get(last);
  if (cached) return cached;
  const { root, total, used } = last.disk;
  if (used === total) return { status: 'full' };

  const series = [];
  for (let i = points.length - 1; i >= 0; i--) {
    const point = points[i];
    if (point.disk?.root !== root || point.disk.total !== total) break;
    series.unshift([point.t, point.disk.used]);
    if (point.gap || (i > 0 && point.t - points[i - 1].t > STEP * 2)) break;
  }
  const forecast = forecastFull(series, {
    capacity: total, drop: total * 0.02, lookbackMs: RETENTION,
    minPoints: 6, minSpanMs: 2 * HOUR, minRatePerHour: total * 0.0001, now: last.t,
  });
  forecasts.set(last, forecast);
  return forecast;
}

function summarize(id, points, status, now, budget) {
  const day = 24 * HOUR;
  const recent = points.filter(({ t }) => t >= now - day);
  const events = recent.map((p, i) =>
    Boolean(p.gap || (p.status !== 'online' && p.status !== recent[i - 1]?.status)));
  const eventCount = events.filter(Boolean).length;
  const result = { id, points: [], eventCount, forecast: status === 'online'
    ? diskForecast(points) : { status: 'unavailable' } };
  const project = (p, i) => ({
    t: p.t, status: p.status, gap: p.gap, cpu: p.cpu, memory: p.memory,
    disk: ratio(p.disk?.used, p.disk?.total), ...(p.sleepMs ? { sleepMs: p.sleepMs } : {}),
    ...(events[i] ? { event: true } : {}),
  });
  const fits = () => Buffer.byteLength(JSON.stringify(result)) <= budget;
  if (recent.length <= 194) {
    result.points = recent.map(project);
    if (fits()) return result;
  }

  // Keep the last reading and one availability event per bucket. Prefer
  // suspend evidence when a bucket also contains transport status changes.
  for (let step = STEP; step <= day; step *= 2) {
    const buckets = new Map();
    for (const [i, p] of recent.entries()) {
      const key = Math.floor(p.t / step);
      const bucket = buckets.get(key) ?? {};
      bucket.last = i;
      if (events[i] && (bucket.event === undefined || p.sleepMs || !recent[bucket.event].sleepMs)) {
        bucket.event = i;
      }
      buckets.set(key, bucket);
    }
    const selected = new Set([...buckets.values()].flatMap(({ event, last }) => [event, last]));
    const display = [];
    let interrupted = false;
    for (const [i, p] of recent.entries()) {
      if (!selected.has(i)) {
        interrupted ||= p.status !== 'online' || Boolean(p.gap);
        continue;
      }
      display.push({ ...project(p, i), ...(interrupted ? { breakBefore: true } : {}) });
      interrupted = false;
    }
    result.points = display;
    if (fits()) return result;
  }
  result.points = [];
  return result;
}

async function readStore(file) {
  try {
    const contents = JSON.parse(await fs.readFile(file, 'utf8'));
    if (contents?.version !== 1 || !Array.isArray(contents.machines)) return new Map();
    return new Map(contents.machines.slice(0, MAX_PCS).filter((entry) =>
      Array.isArray(entry) && typeof entry[0] === 'string' && Array.isArray(entry[1])).map(([id, points]) =>
      [id, points.slice(-MAX_POINTS).filter((p) => Number.isFinite(p?.t) && states.has(p.status))]));
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    return new Map();
  }
}

async function writeStore(dir, file, machines) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const temporary = file + '.tmp';
  await fs.writeFile(temporary, JSON.stringify({ version: 1, machines: [...machines] }), { mode: 0o600 });
  await fs.rename(temporary, file);
}

export function createHistorySampler() {
  let queue = Promise.resolve();
  const stores = new Map();

  async function update({ snapshot, now, dataDir }) {
    const file = path.join(dataDir, 'fleet-history-v1.json');
    if (!stores.has(file)) stores.set(file, { machines: await readStore(file), observed: new Map(), dirty: false });
    const store = stores.get(file);
    const { machines, observed } = store;
    const live = new Map((snapshot.pcs ?? []).filter((pc) =>
      typeof pc?.id === 'string' && pc.id.length > 0 && pc.id.length <= 256).map((pc) => [pc.id, pc]));

    for (const [id, points] of machines) {
      const kept = points.filter(({ t }) => t >= now - RETENTION && t <= now);
      if (kept.length === points.length) continue;
      if (kept.length) machines.set(id, kept);
      else {
        machines.delete(id);
        observed.delete(id);
      }
      store.dirty = true;
    }

    // Keep current machines ahead of removed machines when the fleet is at capacity.
    const ids = [...new Set([...live.keys(), ...machines.keys()])].slice(0, MAX_PCS);
    const retained = new Set(ids);
    for (const id of machines.keys()) {
      if (retained.has(id)) continue;
      machines.delete(id);
      observed.delete(id);
      store.dirty = true;
    }

    const summaries = [];
    const budget = Math.floor((WIRE_BUDGET - 100) / Math.max(1, Math.min(MAX_PCS, live.size))) - 1;
    for (const id of ids) {
      const pc = live.get(id);
      const previous = observed.get(id);
      const points = machines.get(id) ?? [];
      const last = points.at(-1);
      // An absent machine gets a transition, then its old history can expire.
      const status = pc ? (states.has(pc.status) && pc.status !== 'absent' ? pc.status : 'connecting') : 'absent';
      const clock = status === 'online' ? pc.extensions?.history : null;
      const sleepMs = clock ? sleepDuration(previous?.clock, clock) : null;
      const missing = last && (!previous || now - previous.t > MAX_OBSERVATION_GAP);
      const gap = sleepMs ? 'sleep-evidence' : missing ? 'unobserved' : null;
      observed.set(id, { t: now, clock: clock ?? previous?.clock });
      const due = !last || status !== last.status || gap || now - last.t >= STEP;
      if (due && (pc || status !== last?.status) && now >= (last?.t ?? 0)) {
        const point = reading(pc, now, status, gap);
        if (sleepMs) point.sleepMs = sleepMs;
        points.push(point);
        if (points.length > MAX_POINTS) points.shift();
        machines.set(id, points);
        store.dirty = true;
      }
      if (!pc) continue;
      summaries.push(summarize(id, points, status, now, budget));
    }

    if (store.dirty) {
      await writeStore(dataDir, file, machines);
      store.dirty = false;
    }
    return { machines: summaries };
  }

  return (args) => {
    const result = queue.then(() => update(args));
    queue = result.catch(() => {});
    return result;
  };
}

export const sample = createHistorySampler();
