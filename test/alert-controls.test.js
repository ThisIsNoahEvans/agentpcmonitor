import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanQuietHours, inQuietHours, planDelivery, snoozeUntil } from '../src/notify/delivery.js';
import { createEngine } from '../src/notify/engine.js';
import { setThresholdOverrides, validateThresholds } from '../src/notify/thresholds.js';

const T0 = Date.parse('2026-01-01T23:30:00Z'); // 23:30 UTC
const quiet = { enabled: true, start: '22:00', end: '07:00', tz: 'UTC', bypassCritical: true };
const device = (extra = {}) => ({ categories: ['system', 'docker'], ...extra });
const alert = (extra = {}) => ({ category: 'system', title: 't', body: '', urgent: false, key: 'k', at: T0, ...extra });

test('quiet hours cross midnight and respect the time zone', () => {
  assert.equal(inQuietHours(quiet, T0), true);
  assert.equal(inQuietHours(quiet, Date.parse('2026-01-02T12:00:00Z')), false);
  assert.equal(inQuietHours({ ...quiet, tz: 'Asia/Tokyo' }, Date.parse('2026-01-02T12:00:00Z')), false); // 21:00 in Tokyo
});

test('quiet hours validation', () => {
  assert.throws(() => cleanQuietHours({ enabled: true, start: '25:00', end: '07:00', tz: 'UTC' }));
  assert.throws(() => cleanQuietHours({ enabled: true, start: '22:00', end: '22:00', tz: 'UTC' }));
  assert.throws(() => cleanQuietHours({ enabled: true, start: '22:00', end: '07:00', tz: 'Mars/Base' }));
});

test('quiet hours hold alerts but let critical ones through, and record them as suppressed', () => {
  const d = device({ quietHours: quiet });
  const normal = alert({ key: 'a' });
  const urgent = alert({ key: 'b', urgent: true });
  const { perDevice, recorded } = planDelivery([d], [normal, urgent], T0);
  assert.deepEqual(perDevice.get(d).map((a) => a.key), ['b']);
  assert.equal(recorded[0].suppressed, 'quiet hours');
  assert.equal(recorded[1].suppressed, undefined);
  const strict = device({ quietHours: { ...quiet, bypassCritical: false } });
  assert.equal(planDelivery([strict], [urgent], T0).perDevice.get(strict).length, 0);
});

test('snooze applies per category and expires', () => {
  const d = device({ snoozes: { system: T0 + 60_000 } });
  const sys = alert();
  const dock = alert({ category: 'docker', key: 'd' });
  const plan = planDelivery([d], [sys, dock], T0);
  assert.deepEqual(plan.perDevice.get(d).map((a) => a.key), ['d']);
  assert.equal(plan.recorded[0].suppressed, 'snoozed');
  assert.equal(planDelivery([d], [sys], T0 + 120_000).perDevice.get(d).length, 1);
});

test('an alert another device still receives is not marked suppressed; summaries only count delivered alerts', () => {
  const snoozed = device({ snoozes: { all: T0 + 1e6 } });
  const open = device();
  const alerts = [alert({ key: 'a' })];
  const plan = planDelivery([snoozed, open], alerts, T0);
  assert.equal(plan.recorded[0].suppressed, undefined);
  assert.equal(plan.perDevice.get(snoozed).length, 0);
  const many = Array.from({ length: 6 }, (_, i) => alert({ key: `k${i}`, category: i < 5 ? 'system' : 'docker' }));
  const d = device({ snoozes: { docker: T0 + 1e6 } });
  assert.equal(planDelivery([d], many, T0).perDevice.get(d).length, 5);
});

test('snooze until tomorrow ends at 08:00 local', () => {
  const until = snoozeUntil('tomorrow', T0, 'UTC');
  assert.equal(new Date(until).toISOString(), '2026-01-02T08:00:00.000Z');
  assert.equal(snoozeUntil('1h', T0), T0 + 3_600_000);
  assert.equal(snoozeUntil('nope', T0), null);
});

test('threshold validation', () => {
  assert.deepEqual(validateThresholds({ mem: { high: 95, low: 80 } }), { mem: { high: 95, low: 80 } });
  assert.deepEqual(validateThresholds({ mem: { high: 92, low: 85 } }), {}); // defaults are not stored
  assert.throws(() => validateThresholds({ mem: { high: 80, low: 85 } }), /below/);
  assert.throws(() => validateThresholds({ mem: { high: 120, low: 85 } }), /between/);
  assert.throws(() => validateThresholds({ mem: { high: 'x', low: 85 } }), /numbers/);
  assert.throws(() => validateThresholds({ bogus: { high: 2, low: 1 } }), /Unknown/);
});

test('threshold overrides take effect on the next evaluation without a restart', () => {
  const snap = {
    system: { cpu: { usagePct: 10, loadAvg: [1, 1, 1] }, memory: { usedPct: 80, swapPct: 0, available: 1e9 } },
    hardware: { gpu: { available: false }, sensors: [] },
    t3: { service: { active: true, state: 'active' } },
    storage: { filesystems: [] }, limits: { accounts: [] }, runners: { runners: [] }, docker: { available: true, problems: [] },
  };
  const engine = createEngine(null, { now: T0 });
  assert.equal(engine.evaluate(snap, [], { now: T0 }).length, 0);
  setThresholdOverrides({ mem: { high: 75, low: 60 } });
  try {
    engine.evaluate(snap, [], { now: T0 + 1000 });
    const out = engine.evaluate(snap, [], { now: T0 + 130_000 });
    assert.equal(out.some((a) => a.title === 'Memory nearly full'), true);
  } finally {
    setThresholdOverrides({});
  }
});
