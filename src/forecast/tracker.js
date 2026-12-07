// Samples per-disk usage and per-limit-window usage every few minutes, keeps a
// bounded series on disk, and turns it into ETAs. Zero dependencies.
import { readJson, writeJson } from '../notify/store.js';
import { forecastFull } from './math.js';

const FILE = 'forecast-series.json';
const SAMPLE_MS = 5 * 60_000;
const SAVE_MS = 15 * 60_000;
const DISK_KEEP_MS = 14 * 86_400_000;
const LIMIT_KEEP_MS = 8 * 86_400_000;
const MAX_KEYS = 64;

const DISK_OPTS = { drop: 1, lookbackMs: 7 * 86_400_000, minPoints: 24, minSpanMs: 3 * 3_600_000, minRatePerHour: 0.01 };
const LIMIT_OPTS = {
  session: { drop: 5, lookbackMs: 2 * 3_600_000, minPoints: 5, minSpanMs: 20 * 60_000, minRatePerHour: 0.5 },
  weekly: { drop: 5, lookbackMs: 24 * 3_600_000, minPoints: 12, minSpanMs: 3 * 3_600_000, minRatePerHour: 0.1 },
};

export async function createTracker({ now = () => Date.now(), load = true } = {}) {
  const saved = load ? await readJson(FILE, null) : null;
  const series = saved?.series && typeof saved.series === 'object' ? saved.series : {};
  const meta = {}; // key -> latest labels / reset times (not persisted)
  let lastSample = 0;
  let lastSave = now();

  function push(key, t, v, keepMs) {
    if (!Number.isFinite(v)) return;
    if (!series[key] && Object.keys(series).length >= MAX_KEYS) return;
    const arr = (series[key] ||= []);
    arr.push([t, Math.round(v * 100) / 100]);
    const cutoff = t - keepMs;
    let i = 0;
    while (i < arr.length && arr[i][0] < cutoff) i++;
    if (i) arr.splice(0, i);
  }

  function observe(snapshot, t = now()) {
    if (t - lastSample < SAMPLE_MS) return;
    lastSample = t;
    for (const f of snapshot.storage?.filesystems || []) {
      if (!f.filesystem?.startsWith('/dev/')) continue;
      push(`disk:${f.mount}`, t, f.usedPct, DISK_KEEP_MS);
      meta[`disk:${f.mount}`] = { mount: f.mount, usedPct: f.usedPct };
    }
    for (const a of snapshot.limits?.accounts || []) {
      if (!a.updatedAt) continue;
      const name = a.subtitle ? `${a.label} (${a.subtitle})` : a.label;
      for (const [win, label, used, resets] of [
        ['session', a.sessionLabel || '5-hour', a.sessionUsedPct, a.sessionResetsAt],
        ['weekly', a.weeklyLabel || 'weekly', a.weeklyUsedPct, a.weeklyResetsAt],
      ]) {
        const key = `limit:${a.id}:${win}`;
        push(key, t, used, LIMIT_KEEP_MS);
        meta[key] = { id: a.id, name, win, label, usedPct: used, resetsAt: Date.parse(resets) || null };
      }
    }
    if (t - lastSave >= SAVE_MS) save(t);
  }

  function save(t = now()) {
    lastSave = t;
    return writeJson(FILE, { series });
  }

  function forecasts(t = now()) {
    const disks = [];
    const limits = [];
    for (const [key, m] of Object.entries(meta)) {
      const s = series[key];
      if (!s) continue;
      if (key.startsWith('disk:')) {
        disks.push({ ...m, ...forecastFull(s, { ...DISK_OPTS, now: t }) });
      } else {
        const f = forecastFull(s, { ...LIMIT_OPTS[m.win], now: t });
        const willHit = f.status === 'ok' && m.resetsAt != null && t + f.etaMs < m.resetsAt;
        limits.push({ ...m, ...f, willHit });
      }
    }
    return { disks, limits };
  }

  return { observe, forecasts, save, series };
}
