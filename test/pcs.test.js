import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createFleet } from '../src/collectors/pcs.js';
import { activity, probe } from '../src/collectors/pcProbe.js';
import { DatabaseSync } from 'node:sqlite';

const snapshot = { system: { host: { hostname: 'hub' }, cpu: {}, memory: {} }, storage: { filesystems: [] } };

test('single-host and idle sampling do not connect to peers', () => {
  assert.deepEqual(createFleet('')(snapshot, true), []);
  const fleet = createFleet('a, b,a', () => assert.fail('unexpected SSH'));
  assert.deepEqual(fleet(snapshot, false).map(p => p.hostname), ['hub', 'a', 'b']);
});

test('peers refresh independently and retain timestamped last reports on failure', async () => {
  let calls = 0;
  const fleet = createFleet('a,b', async target => {
    calls++;
    if (target === 'b' || calls === 3) throw Error('offline');
    return { hostname: 'remote', id: 'local', status: 'stale' };
  });
  const now = Date.now();
  fleet(snapshot, true, now);
  fleet(snapshot, true, now);
  await setImmediate();
  const pcs = fleet(snapshot, true, now + 2000);
  assert.equal(calls, 2);
  assert.equal(pcs[1].id, 'peer-0');
  assert.equal(pcs[1].status, 'online');
  assert.equal(pcs[2].status, 'offline');
  assert.equal(fleet(snapshot, false, now + 40000)[1].status, 'stale');
  fleet(snapshot, true, now + 41000);
  await setImmediate();
  const failed = fleet(snapshot, true, now + 42000)[1];
  assert.equal(failed.status, 'offline');
  assert.equal(failed.seen, pcs[1].seen);
  fleet(snapshot, true, now + 61000);
  await setImmediate();
  assert.equal(fleet(snapshot, true, now + 62000)[1].status, 'online');
});

test('probe measures the machine even when T3 is unavailable', async () => {
  assert.equal(activity(DatabaseSync, ':memory:'), null);
  const pc = await probe();
  assert.ok(pc.hostname && pc.memory.total > 0 && pc.disk.total > 0);
  assert.ok(pc.cpu >= 0 && pc.cpu <= 100);
});
