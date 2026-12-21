import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  activeThreads, availability, batteryReading, diskReading, memoryReading, pcName, readExt, safeUrl, thermalReading, toMs,
} from '../src/notify/fleetSignals.js';

const raise = (r) => (r.raise.critical ? 'critical' : r.raise.warn ? 'warn' : 'ok');

test('Linux PSI, macOS free percentage and Windows fallback are read as the probes send them', () => {
  const linux = (some, full) => memoryReading({ memory: { total: 100, used: 10, pressure: { someAvg10Pct: some, fullAvg10Pct: full } } });
  assert.equal(raise(linux(2, 0)), 'ok');
  assert.equal(raise(linux(25, 1)), 'warn');
  assert.equal(raise(linux(5, 6)), 'warn');
  assert.equal(raise(linux(45, 2)), 'critical');
  assert.equal(linux(25, 1).via, 'psi');
  assert.equal(raise(linux(25, null)), 'warn', 'a missing full stall is not a zero');

  const mac = (freePct) => memoryReading({ memory: { total: 100, used: 90, pressure: { freePct } } });
  assert.equal(raise(mac(40)), 'ok');
  assert.equal(raise(mac(12)), 'warn');
  assert.equal(raise(mac(5)), 'critical');

  const windows = memoryReading({ memory: { total: 100, used: 95, pressure: null } });
  assert.equal(windows.via, 'usage');
  assert.equal(raise(windows), 'warn');
  assert.equal(raise(memoryReading({ memory: { total: 100, used: 98 } })), 'critical');
  assert.equal(memoryReading({ memory: { pressure: null } }), null, 'no total, no reading');
  assert.equal(memoryReading({}), null);
  assert.equal(memoryReading({ memory: { total: 100, used: 10, pressure: 'surprising' } }).via, 'usage', 'unknown wording is not guessed at');
});

test('hysteresis: a reading clears only well below where it raised', () => {
  const r = memoryReading({ memory: { total: 100, used: 90 } });
  assert.equal(r.raise.warn, false);
  assert.equal(r.clear.warn, false, '90% is below 92 but not yet below 85');
  assert.equal(memoryReading({ memory: { total: 100, used: 80 } }).clear.warn, true);
});

test('thermal: hottest sensor, macOS speed limit, and missing data', () => {
  const sensors = (...temps) => thermalReading({ thermal: { sensors: temps.map((tempC, i) => ({ name: `zone${i}`, tempC })) } });
  assert.equal(raise(sensors(40, 55)), 'ok');
  assert.equal(raise(sensors(40, 93)), 'warn');
  assert.match(sensors(40, 93).text, /93°C \(zone1\)/);
  assert.equal(raise(sensors(102)), 'critical');
  assert.equal(sensors(), null);
  assert.equal(sensors(-300, 900), null, 'implausible sensor values are dropped');
  assert.equal(raise(thermalReading({ thermal: { speedLimitPct: 100 } })), 'ok');
  assert.equal(raise(thermalReading({ thermal: { speedLimitPct: 70 } })), 'warn');
  assert.equal(raise(thermalReading({ thermal: { speedLimitPct: 40 } })), 'critical');
  assert.equal(thermalReading({ thermal: null }), null);
  assert.equal(thermalReading({}), null);
  assert.equal(raise(thermalReading({ thermal: 'Serious' })), 'warn');
});

test('disk and battery only judge what is reported', () => {
  assert.equal(raise(diskReading({ disk: { root: 'C:', total: 100, used: 97 } })), 'critical');
  assert.equal(diskReading({ disk: null }), null);
  assert.equal(diskReading({ disk: { total: 0, used: 0 } }), null);
  assert.equal(raise(batteryReading({ battery: { percent: 10, charging: false } })), 'warn');
  assert.equal(raise(batteryReading({ battery: { percent: 10, charging: true } })), 'ok');
  assert.equal(raise(batteryReading({ battery: { percent: 4, charging: false } })), 'critical');
  assert.equal(batteryReading({ battery: { percent: 10, charging: null } }), null, 'unknown charging state is not a drain');
  assert.equal(batteryReading({ battery: null }), null);
});

test('availability states every signal explicitly, per OS', () => {
  const linux = availability({
    id: 'a', threads: [{ id: 't', state: 'running', updatedAt: '2026-01-01T00:00:00Z' }],
    memory: { total: 10, used: 1, pressure: { someAvg10Pct: 1 } }, thermal: { sensors: [{ name: 'x', tempC: 40 }] },
    disk: { total: 10, used: 1 }, battery: null,
  });
  assert.equal(linux.input.state, 'available');
  assert.equal(linux.stalled.state, 'available');
  assert.equal(linux.completion.state, 'partial');
  assert.equal(linux.memory.state, 'available');
  assert.equal(linux.battery.state, 'unavailable');

  const windows = availability({ id: 'w', threads: null, memory: { total: 10, used: 1, pressure: null }, thermal: null, disk: { total: 1, used: 0 }, battery: { percent: 50, charging: null } });
  assert.equal(windows.input.state, 'unavailable');
  assert.equal(windows.stalled.state, 'unavailable');
  assert.equal(windows.completion.state, 'unavailable');
  assert.equal(windows.memory.state, 'partial');
  assert.equal(windows.thermal.state, 'unavailable');
  assert.equal(windows.battery.state, 'unavailable');

  assert.equal(availability({ id: 'local' }, { local: true }).disconnect.state, 'unavailable');
  assert.equal(availability({ id: 'p' }).disconnect.state, 'available');

  const withExt = availability({ id: 'p', threads: [], extensions: { agents: { v: 1, t3: { available: true }, runs: [], requests: [] } } });
  assert.equal(withExt.completion.state, 'available');
});

test('extension data is validated rather than trusted', () => {
  assert.equal(readExt({}), null);
  assert.equal(readExt({ extensions: { agents: { v: 2 } } }), null);
  assert.equal(readExt({ extensions: { agents: 'x' } }), null);
  const e = readExt({ extensions: { agents: { v: 1, t3: { available: false, reason: 'no db' }, runs: [{ id: 'r' }], requests: [{ id: 'q' }] } } });
  assert.deepEqual(e.runs, [], 'nothing is used from a report that says T3 is unavailable');
  const ok = readExt({ extensions: { agents: { v: 1, t3: { available: true }, runs: [{ id: 'r' }, null, { x: 1 }, 'z'], requests: 5 } } });
  assert.deepEqual(ok.runs, [{ id: 'r' }]);
  assert.deepEqual(ok.requests, []);
});

test('helpers: times, links and names', () => {
  assert.equal(toMs('2026-01-01T00:00:00Z'), Date.parse('2026-01-01T00:00:00Z'));
  assert.equal(toMs(1700000000000), 1700000000000);
  for (const bad of [null, undefined, '', 'nope', 0, -5, NaN, {}]) assert.equal(toMs(bad), null);
  assert.equal(safeUrl('https://t3.example/threads/a/b'), 'https://t3.example/threads/a/b');
  assert.equal(safeUrl('http://100.64.0.1:3773/x'), 'http://100.64.0.1:3773/x');
  for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'ftp://x', '//x', 'x', null, 5, `https://x/${'a'.repeat(3000)}`]) assert.equal(safeUrl(bad), null);
  assert.equal(pcName({ name: 'Studio', hostname: 'h' }), 'Studio');
  assert.equal(pcName({ hostname: 'h', id: 'i' }), 'h');
  assert.equal(pcName({ id: 'i' }), 'i');
  assert.equal(pcName(null), 'Unknown PC');
});

test('threads: waiting takes its own class and bad entries are dropped', () => {
  const t = activeThreads({ threads: [{ id: 1, state: 'waiting' }, { state: 'running' }, null, { id: 'b', state: 'Running', updatedAt: 'x' }, { id: 'c', state: 'mystery' }] });
  assert.deepEqual(t.map((x) => [x.id, x.cls, x.updatedAt]), [['1', 'waiting', null], ['b', 'running', null], ['c', 'other', null]]);
  assert.equal(activeThreads({ threads: null }), null);
  assert.equal(activeThreads({}), null);
  assert.deepEqual(activeThreads({ threads: [] }), []);
});
