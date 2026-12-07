import assert from 'node:assert/strict';
import { test } from 'node:test';
import { forecastFull, theilSen } from '../src/forecast/math.js';
import { createEngine } from '../src/notify/engine.js';

const H = 3_600_000;
const T0 = Date.parse('2026-01-10T00:00:00Z');
const DISK = { drop: 1, lookbackMs: 7 * 24 * H, minPoints: 24, minSpanMs: 3 * H, minRatePerHour: 0.01 };
// One point every 5 minutes for `hours`, value = f(hours elapsed).
const series = (hours, f) => Array.from({ length: hours * 12 + 1 }, (_, i) => [T0 + i * 300_000, f(i / 12)]);
const nowAt = (hours) => T0 + hours * H;

test('rising disk gives an ETA', () => {
  const f = forecastFull(series(48, (h) => 50 + h * 0.5), { ...DISK, now: nowAt(48) });
  assert.equal(f.status, 'ok');
  assert.ok(Math.abs(f.ratePerHour - 0.5) < 0.01);
  assert.ok(Math.abs(f.etaMs / H - 52) < 1, `eta ${f.etaMs / H}h`);
});

test('flat or falling series is suppressed', () => {
  assert.equal(forecastFull(series(48, () => 60), { ...DISK, now: nowAt(48) }).status, 'flat');
  assert.equal(forecastFull(series(48, (h) => 80 - h * 0.1), { ...DISK, now: nowAt(48) }).status, 'flat');
});

test('too little data is suppressed', () => {
  assert.equal(forecastFull(series(1, (h) => 50 + h), { ...DISK, now: nowAt(1) }).status, 'insufficient');
});

test('sawtooth: only the data after the last cleanup counts', () => {
  // Climbs 60 -> 90 over 60h, cleanup to 60, then climbs again at 0.25%/h for 12h.
  const s = series(72, (h) => (h < 60 ? 60 + h * 0.5 : 60 + (h - 60) * 0.25));
  const f = forecastFull(s, { ...DISK, now: nowAt(72) });
  assert.equal(f.status, 'ok');
  assert.ok(Math.abs(f.ratePerHour - 0.25) < 0.01);
  // Cleanup just ran: not enough data afterwards, so nothing is claimed.
  const fresh = series(61, (h) => (h < 60 ? 60 + h * 0.5 : 60 + (h - 60) * 0.25));
  assert.equal(forecastFull(fresh, { ...DISK, now: nowAt(61) }).status, 'insufficient');
});

test('Theil-Sen ignores an outlier spike', () => {
  const pts = series(10, (h) => 50 + h * 0.2);
  pts[60][1] = 99;
  assert.ok(Math.abs(theilSen(pts) * H - 0.2) < 0.02);
});

const forecastSnap = (disk, limit) => ({
  system: { cpu: { usagePct: 1, loadAvg: [0, 0, 0] }, memory: { usedPct: 10, swapPct: 0, available: 1e10 } },
  hardware: { gpu: { available: false }, sensors: [] },
  t3: { service: { active: true, state: 'active' } },
  storage: { filesystems: [] }, limits: { accounts: [] }, runners: { runners: [] }, docker: { available: true, problems: [] },
  forecasts: { disks: disk ? [disk] : [], limits: limit ? [limit] : [] },
});
const okDisk = (days) => ({ mount: '/', usedPct: 70, status: 'ok', etaMs: days * 24 * H });
const at = (s) => ({ now: T0 + s * 1000 });

test('disk forecast alert fires once, holds, and recovers quietly', () => {
  const engine = createEngine(null, { now: T0 });
  assert.deepEqual(engine.evaluate(forecastSnap(okDisk(5)), [], at(0)), []);
  const fired = engine.evaluate(forecastSnap(okDisk(5)), [], at(3600));
  assert.deepEqual(fired.map((a) => a.title), ['Disk projected to fill']);
  assert.match(fired[0].body, /about 5d/);
  assert.deepEqual(engine.evaluate(forecastSnap(okDisk(4)), [], at(7200)), []);
  // ETA wobbling just above the threshold does not clear; going flat does.
  engine.evaluate(forecastSnap(okDisk(8)), [], at(7300));
  assert.deepEqual(engine.evaluate(forecastSnap(okDisk(6)), [], at(7400)), []);
  engine.evaluate(forecastSnap({ mount: '/', usedPct: 70, status: 'flat' }), [], at(7500));
  assert.deepEqual(engine.evaluate(forecastSnap(okDisk(3)), [], at(7600)), []);
  assert.equal(engine.evaluate(forecastSnap(okDisk(3)), [], at(7600 + 3600)).length, 1);
});

test('limit forecast alert fires only when it will hit before reset', () => {
  const limit = (willHit, usedPct = 50) => ({ id: 'a', name: 'Claude', win: 'session', label: '5-hour', usedPct, status: 'ok', etaMs: 2 * H, willHit });
  const engine = createEngine(null, { now: T0 });
  assert.deepEqual(engine.evaluate(forecastSnap(null, limit(false)), [], at(0)), []);
  engine.evaluate(forecastSnap(null, limit(true)), [], at(10));
  const fired = engine.evaluate(forecastSnap(null, limit(true)), [], at(400));
  assert.deepEqual(fired.map((a) => a.title), ['Claude on pace to hit its limit']);
  assert.deepEqual(engine.evaluate(forecastSnap(null, limit(true)), [], at(800)), []);
  engine.evaluate(forecastSnap(null, limit(false)), [], at(900));
  engine.evaluate(forecastSnap(null, limit(true)), [], at(1000));
  assert.equal(engine.evaluate(forecastSnap(null, limit(true)), [], at(1400)).length, 1);
  // Already at 90%+: the existing "nearly used up" alert covers it.
  const e2 = createEngine(null, { now: T0 });
  e2.evaluate(forecastSnap(null, limit(true, 95)), [], at(0));
  assert.deepEqual(e2.evaluate(forecastSnap(null, limit(true, 95)), [], at(400)), []);
});

test('tracker samples every 5 minutes and forecasts disks and limit windows', async () => {
  const { createTracker } = await import('../src/forecast/tracker.js');
  const tracker = await createTracker({ load: false, now: () => T0 });
  for (let i = 0; i <= 12 * 12; i++) {
    const h = i / 12;
    tracker.observe({
      storage: { filesystems: [{ filesystem: '/dev/nvme0n1p2', mount: '/', usedPct: 50 + h * 0.5 }, { filesystem: 'tmpfs', mount: '/run', usedPct: 1 }] },
      limits: { accounts: [{ id: 'a', label: 'Claude', updatedAt: 1, sessionLabel: '5-hour', sessionUsedPct: h * 5, sessionResetsAt: new Date(T0 + 24 * H).toISOString(), weeklyUsedPct: 5 }] },
    }, T0 + i * 300_000);
    tracker.observe({ storage: { filesystems: [] } }, T0 + i * 300_000 + 1000); // within 5 min: ignored
  }
  const f = tracker.forecasts(T0 + 12 * H);
  assert.deepEqual(f.disks.map((d) => d.mount), ['/']);
  assert.equal(f.disks[0].status, 'ok');
  const session = f.limits.find((l) => l.win === 'session');
  assert.equal(session.status, 'ok');
  assert.equal(session.willHit, true); // 40% left at 5%/h hits in 8h; the reset is 12h away
  assert.equal(f.limits.find((l) => l.win === 'weekly').status, 'flat');
});
