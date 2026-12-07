import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildDigest, dueRun, lastScheduled, parseTime, zonedInstant } from '../src/notify/digest.js';

const NOW = Date.parse('2026-03-10T12:00:00Z');
const alert = (category, title, hoursAgo) => ({ category, title, body: '', at: NOW - hoursAgo * 3_600_000 });
const T8 = parseTime('08:00');

test('parseTime accepts HH:MM only', () => {
  assert.deepEqual(parseTime('7:05'), { hour: 7, minute: 5 });
  assert.equal(parseTime('24:00'), null);
  assert.equal(parseTime('nope'), null);
});

test('digest summarises the last 24h and ignores older alerts', () => {
  const d = buildDigest([
    alert('agent-done', 'Agent finished (5m)', 1),
    alert('agent-done', 'Agent run failed', 2),
    alert('agent-input', 'Agent needs approval', 3),
    alert('limits', 'Claude at 90%', 4),
    alert('docker', 'Container unhealthy', 5),
    alert('agent-done', 'Agent finished (9m)', 30),
  ], { now: NOW, diskDeltaBytes: 5 * 1024 ** 3 });
  assert.match(d.body, /1 run finished, 1 failed/);
  assert.match(d.body, /asked for you 1 time/);
  assert.match(d.body, /Claude at 90%/);
  assert.match(d.body, /Other alerts: 1/);
  assert.match(d.body, /\+5\.0 GB/);
  assert.equal(d.alertCount, 5);
});

test('nothing in 24h gives no digest', () => {
  assert.equal(buildDigest([alert('system', 'x', 40)], { now: NOW }), null);
  assert.equal(buildDigest([], { now: NOW }), null);
});

test('due once per day, and a missed run catches up once', () => {
  const tz = 'UTC';
  const before = Date.parse('2026-03-10T07:59:00Z');
  const after = Date.parse('2026-03-10T08:01:00Z');
  const ran = Date.parse('2026-03-10T08:00:00Z');
  assert.equal(dueRun(before, Date.parse('2026-03-09T08:00:00Z'), T8, tz), null);
  assert.equal(dueRun(after, Date.parse('2026-03-09T08:00:00Z'), T8, tz), ran);
  assert.equal(dueRun(after, ran, T8, tz), null);
  // Off for three days: one catch-up, then nothing.
  const later = Date.parse('2026-03-13T20:00:00Z');
  const caught = dueRun(later, ran, T8, tz);
  assert.equal(caught, Date.parse('2026-03-13T08:00:00Z'));
  assert.equal(dueRun(later, caught, T8, tz), null);
});

test('scheduling follows wall-clock time across DST', () => {
  const tz = 'America/New_York';
  // US spring-forward is 2026-03-08: 08:00 is UTC-5 before, UTC-4 after.
  assert.equal(zonedInstant({ year: 2026, month: 3, day: 7 }, T8, tz), Date.parse('2026-03-07T13:00:00Z'));
  assert.equal(zonedInstant({ year: 2026, month: 3, day: 9 }, T8, tz), Date.parse('2026-03-09T12:00:00Z'));
  // A time inside the skipped hour still happens once, just after the gap.
  const skipped = zonedInstant({ year: 2026, month: 3, day: 8 }, parseTime('02:30'), tz);
  assert.equal(skipped, Date.parse('2026-03-08T07:30:00Z'));
  // Fall back 2026-11-01: 01:30 happens twice; use the first.
  assert.equal(zonedInstant({ year: 2026, month: 11, day: 1 }, parseTime('01:30'), tz), Date.parse('2026-11-01T05:30:00Z'));
  // Before today's time, the latest run is yesterday's.
  assert.equal(lastScheduled(Date.parse('2026-03-09T11:00:00Z'), T8, tz), Date.parse('2026-03-08T12:00:00Z'));
});
