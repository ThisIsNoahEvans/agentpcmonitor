import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { errorTotal, parseSmartctl, withTrend } from '../src/collectors/smart.js';
import { createEngine } from '../src/notify/engine.js';

const fx = (n) => JSON.parse(fs.readFileSync(new URL(`./fixtures/smart/${n}.json`, import.meta.url), 'utf8'));
const T0 = Date.parse('2026-01-01T00:00:00Z');
const DAY = 86_400_000;

test('parses NVMe health log', () => {
  const d = parseSmartctl(fx('nvme'));
  assert.equal(d.kind, 'nvme');
  assert.equal(d.percentUsed, 3);
  assert.equal(d.availableSpare, 100);
  assert.equal(d.bytesWritten, 20_000_000 * 512_000);
  assert.equal(d.mediaErrors, 0);
  assert.equal(d.powerOnHours, 2100);
});

test('parses SATA attributes', () => {
  const d = parseSmartctl(fx('sata'));
  assert.equal(d.kind, 'sata');
  assert.equal(d.reallocated, 2);
  assert.equal(d.pending, 1);
  assert.equal(d.percentUsed, 3);
  assert.equal(errorTotal(d), 3);
});

test('permission denied is a state, not a drive', () => {
  assert.equal(parseSmartctl(fx('denied')).error, 'denied');
});

test('trend gives write rate and error growth', () => {
  const d = parseSmartctl(fx('nvme-worn'));
  const t = withTrend(d, [{ ts: T0, bytes: d.bytesWritten - 1e12, errors: 1 }], T0 + 2 * DAY);
  assert.equal(Math.round(t.writeBytesPerDay), 5e11);
  assert.equal(t.errorsIncreased, 2);
  assert.equal(withTrend(d, [], T0).writeBytesPerDay, null);
});

const snap = (drive) => ({
  system: { cpu: { usagePct: 1, loadAvg: [0, 0, 0] }, memory: { usedPct: 1, swapPct: 0, available: 1e10 } },
  hardware: { gpu: { available: false }, sensors: [] }, t3: { service: { active: true, state: 'active' } },
  storage: { filesystems: [], smart: { state: 'ok', drives: drive ? [drive] : [] } },
  limits: { accounts: [] }, runners: { runners: [] }, docker: { available: true, problems: [] },
});

test('worn drive alerts once, and recovers quietly', () => {
  const engine = createEngine(null, { now: T0 });
  const worn = withTrend(parseSmartctl(fx('nvme-worn')), [{ ts: T0, bytes: 0, errors: 0 }], T0 + DAY);
  const first = engine.evaluate(snap(worn), [], { now: T0 + 1000 }).map((a) => a.title);
  assert.ok(first.includes('Drive reports a critical warning'));
  assert.ok(first.includes('Drive spare capacity is low'));
  assert.ok(first.includes('Drive 92% worn'));
  assert.ok(first.includes('Drive errors are increasing'));
  assert.deepEqual(engine.evaluate(snap(worn), [], { now: T0 + 5000 }), []);
  assert.deepEqual(engine.evaluate(snap(withTrend({ ...parseSmartctl(fx('nvme')), device: worn.device }, [], T0)), [], { now: T0 + 9000 }), []);
  const again = engine.evaluate(snap(worn), [], { now: T0 + 12000 }).map((a) => a.title);
  assert.ok(again.includes('Drive 92% worn'));
});

test('a healthy drive and a missing smartctl raise nothing', () => {
  const engine = createEngine(null, { now: T0 });
  assert.deepEqual(engine.evaluate(snap(withTrend(parseSmartctl(fx('nvme')), [], T0)), [], { now: T0 }), []);
  const s = snap(null); s.storage.smart = { state: 'missing', drives: [] };
  assert.deepEqual(engine.evaluate(s, [], { now: T0 }), []);
});
