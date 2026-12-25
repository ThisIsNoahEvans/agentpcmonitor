import test from 'node:test';
import assert from 'node:assert/strict';
import { runnerPeers } from '../src/collectors/runnerPeers.js';
import { summarizeRunners } from '../src/collectors/runners.js';

test('remote runners stay read-only, unique and expire without offline alarms', async () => {
  const local = Array.from({ length: 20 }, (_, i) => ({
    name: 'runner-' + i, agentName: 'pc-' + i, service: { unit: 'local', active: true },
    workBytes: 10, state: 'idle',
  }));
  const remote = local.slice(0, 6).map((r, i) => ({
    ...r, agentName: 'server-' + i, state: i > 1 ? 'standby' : i ? 'busy' : 'idle',
    busy: i === 1, service: { unit: 'local', active: i < 2 },
  }));
  const poll = runnerPeers('server,server', async () => ({ at: 100, runners: [...remote, local[0]] }));
  poll(100);
  await new Promise(resolve => setImmediate(resolve));
  const all = summarizeRunners(local, poll(101));
  assert.deepEqual(all.summary, { total: 26, active: 22, standby: 4, busy: 1, down: 0, totalWorkBytes: 260 });
  assert.equal(all.runners[0].service.unit, 'local');
  assert.equal(all.runners[20].service.unit, null);
  assert.equal(all.runners[20].name, 'server-0');
  const stale = summarizeRunners(local, poll(40000));
  assert.equal(stale.summary.total, 20);
  assert.equal(stale.summary.down, 0);
  assert.match(stale.alerts[0].message, /stale/);
});

test('selecting the server isolates its runners, totals and alerts', async () => {
  const { scopedRunners, renderScopeView } = await import('../src/public/pcs.js');
  const { peerId } = await import('../src/collectors/peerId.js');
  const id = peerId('user@server');
  const sample = { agentName: 'server-1', state: 'idle', workBytes: 42, service: { active: true } };
  const poll = runnerPeers('user@server', async () => ({ at: 100, runners: [sample] }));
  poll(100);
  await new Promise(resolve => setImmediate(resolve));
  const all = summarizeRunners([{ ...sample, name: 'pc', agentName: 'pc', state: 'down' }], poll(101));
  assert.equal(scopedRunners(all, 'all').runners.length, 2);
  const remote = scopedRunners(all, id);
  assert.deepEqual(remote.runners.map(r => r.name), ['server-1']);
  assert.equal(remote.summary.totalWorkBytes, 42);
  assert.deepEqual(remote.alerts, []);
  assert.equal(scopedRunners(all, 'other').summary.total, 0);
  const html = renderScopeView('overview', id, [{ id, status: 'online' }], { snapshot: { runners: all } });
  assert.match(html, /data-goto-sub="runners"/);
});
