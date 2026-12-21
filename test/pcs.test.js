import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createFleet } from '../src/collectors/pcs.js';
import { activity, machineDetails, probe } from '../src/collectors/pcProbe.js';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const snapshot = { system: { host: { hostname: 'hub' }, cpu: {}, memory: {} }, storage: { filesystems: [] } };

test('single-host and idle sampling do not connect to peers', () => {
  const [local] = createFleet('')(snapshot, false, 500);
  assert.equal(local.id, 'local');
  assert.equal(local.seen, 500);
  assert.equal(local.threads, null);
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
  const reordered = createFleet('b,a,c')(snapshot, false);
  assert.equal(pcs[1].id, reordered[2].id);
  assert.notEqual(pcs[1].id, 'local');
  assert.equal(pcs[2].seen, null);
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

test('T3 activity deduplicates threads and timestamps waiting threads', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'apm-threads-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'state.sqlite');
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE orchestration_v2_projection_runs (thread_id, status, completed_at);
    CREATE TABLE orchestration_v2_projection_runtime_requests (thread_id, status);
    CREATE TABLE orchestration_v2_projection_threads (thread_id, project_id, title, deleted_at, updated_at, payload_json);
    CREATE TABLE projection_projects (project_id, title);
    INSERT INTO projection_projects VALUES ('p', 'Project');
    INSERT INTO orchestration_v2_projection_threads VALUES
      ('one', 'p', 'Thread', NULL, '2026-12-20T10:00:00Z', '{"worktreePath":"/work/one"}'),
      ('deleted', 'p', 'Deleted', '2026-12-20', '2026-12-20T10:00:00Z', '{}');
    INSERT INTO orchestration_v2_projection_runs VALUES
      ('one', 'running', NULL), ('one', 'running', NULL), ('deleted', 'running', NULL);
    INSERT INTO orchestration_v2_projection_runtime_requests VALUES ('one', 'pending');
  `);
  db.close();
  assert.deepEqual(activity(DatabaseSync, file).map(row => ({ ...row })), [{
    id: 'one', updatedAt: '2026-12-20T10:00:00Z', worktreePath: '/work/one',
    title: 'Thread', project: 'Project', state: 'waiting',
  }]);
});

test('fleet bounds concurrent SSH reads and tolerates synchronous failures', async () => {
  const requests = [];
  const fleet = createFleet('a,b,c,d,e', target => {
    if (target === 'a') throw Error('offline');
    return new Promise(resolve => requests.push({ target, resolve }));
  });
  const first = fleet(snapshot, true, 500);
  assert.equal(first[5].status, 'connecting');
  await setImmediate();
  assert.deepEqual(requests.map(p => p.target), ['b', 'c', 'd']);
  assert.equal(fleet(snapshot, true, 501)[1].status, 'offline');
  await setImmediate();
  assert.deepEqual(requests.map(p => p.target), ['b', 'c', 'd', 'e']);
  requests.forEach(p => p.resolve({ hostname: p.target }));
});

test('probe can run as serialized source with no repo imports', () => {
  const source = `${activity}\n${machineDetails}\n${probe}
    probe().then(report => console.log(JSON.stringify(report)));
  `;
  const pc = JSON.parse(execFileSync(process.execPath, ['-'], {
    input: source, env: { ...process.env, T3_STATE_DB: ':memory:' },
    timeout: 9000, maxBuffer: 512 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
  }));
  assert.equal(pc.status, 'online');
  assert.equal(pc.threads, null);
  assert.ok(Number.isFinite(pc.seen));
  assert.ok(pc.processes === null || pc.processes.length <= 64);
});
