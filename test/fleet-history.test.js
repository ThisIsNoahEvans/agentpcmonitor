import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as history from '../src/fleet/history.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const START = Date.UTC(2026, 0, 1);
const GIB = 1024 ** 3;

function machine(id = 'local', overrides = {}) {
  return {
    id, hostname: id, platform: 'Linux', status: 'online', cpu: 0,
    memory: { used: 2 * GIB, total: 8 * GIB, pressure: 'normal' },
    disk: { root: '/', used: 50 * GIB, total: 100 * GIB },
    threads: [], ...overrides,
  };
}

async function fixture(t) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'apm-fleet-history-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const run = (sampler = history.createHistorySampler()) =>
    (offset, ...pcs) => sampler({ snapshot: { pcs }, dataDir, now: START + offset });
  return { run, file: path.join(dataDir, 'fleet-history-v1.json') };
}

test('history persists per stable ID and preserves zeros, gaps and unknown values', async (t) => {
  const { run, file } = await fixture(t);
  const sample = run();
  await sample(0, machine(), machine('peer', { cpu: null, disk: null }));
  const restarted = run();
  const result = await restarted(20 * MIN, machine('peer', { hostname: 'Renamed', status: 'stale' }), machine());
  const [peer, local] = result.machines;
  assert.equal(peer.id, 'peer');
  assert.deepEqual(peer.points.map((p) => [p.status, p.cpu, p.disk, p.gap]), [
    ['online', null, null, null], ['stale', null, null, 'unobserved'],
  ]);
  assert.deepEqual(local.points.map((p) => p.cpu), [0, 0]);
  assert.equal(local.points.at(-1).memory, 25);
  assert.equal(peer.forecast.status, 'unavailable');
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
});

test('unreachable, detected sleep and unknown downtime remain distinct', async (t) => {
  const { run } = await fixture(t);
  const sample = run();
  const clocked = (status, session, offsetMs) => machine('peer', {
    status, extensions: { history: { session, offsetMs } },
  });
  await sample(0, clocked('online', 'a', 0));
  await sample(MIN, clocked('offline', 'a', 0));
  const woke = await sample(2 * MIN, clocked('online', 'a', MIN));
  assert.deepEqual(woke.machines[0].points.map((p) => [p.status, p.gap]), [
    ['online', null], ['offline', null], ['online', 'sleep-evidence'],
  ]);
  assert.equal(woke.machines[0].points.at(-1).sleepMs, MIN);
  const unknown = await sample(20 * MIN, clocked('online', 'b', 20 * MIN));
  assert.equal(unknown.machines[0].points.at(-1).gap, 'unobserved');
  assert.equal(unknown.machines[0].points.at(-1).sleepMs, undefined);
});

test('disk forecast uses continuous readings on the same volume and resets on cleanup or resize', async (t) => {
  const { run } = await fixture(t);
  const sample = run();
  for (let min = 0; min < 120; min++) {
    await sample(min * MIN, machine('local', { disk: { root: '/', used: (50 + min / 12) * GIB, total: 100 * GIB } }));
  }
  const fit = await sample(2 * HOUR, machine('local', { disk: { root: '/', used: 60 * GIB, total: 100 * GIB } }));
  assert.equal(fit.machines[0].forecast.status, 'ok');
  assert.ok(Math.abs(fit.machines[0].forecast.etaMs - 8 * HOUR) < MIN);
  const afterGap = await sample(3 * HOUR, machine());
  assert.equal(afterGap.machines[0].forecast.status, 'insufficient');

  for (let min = 181; min < 315; min++) {
    await sample(min * MIN, machine('local', { disk: { root: '/', used: (50 + (min - 180) / 12) * GIB, total: 100 * GIB } }));
  }
  const cleanup = await sample(315 * MIN, machine());
  assert.equal(cleanup.machines[0].forecast.status, 'insufficient');
  const resized = await sample(6 * HOUR, machine('local', { disk: { root: '/', used: 50 * GIB, total: 80 * GIB } }));
  assert.equal(resized.machines[0].forecast.status, 'insufficient');
  const full = await sample(7 * HOUR, machine('local', { disk: { root: '/', used: 80 * GIB, total: 80 * GIB } }));
  assert.equal(full.machines[0].forecast.status, 'full');
});

test('retention bounds rows and machines and stores only projected metrics', async (t) => {
  const { run, file } = await fixture(t);
  const sample = run();
  const secret = 'private-project-title';
  const pcs = Array.from({ length: 65 }, (_, i) => machine(String(i), { threads: [{ title: secret }] }));
  assert.equal((await sample(0, ...pcs)).machines.length, 64);
  assert.equal((await sample(MIN)).machines.length, 0);
  await sample(8 * 24 * HOUR, machine());
  const content = await fs.readFile(file, 'utf8');
  assert.doesNotMatch(content, new RegExp(secret));
  assert.deepEqual(JSON.parse(content).machines.map(([id]) => id), ['local']);

  const updates = Array.from({ length: 1040 }, (_, i) =>
    sample(9 * 24 * HOUR + i * MIN, machine('local', { status: i % 2 ? 'online' : 'offline' })));
  await Promise.all(updates);
  const saved = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(saved.machines[0][1].length, 1024);
  assert.equal(saved.machines[0][1].at(-1).status, 'online');
  assert.equal(history.action, undefined);
  assert.equal(history.execute, undefined);
});

test('full retention and dense availability transitions stay within the transport limit', async (t) => {
  const { run, file } = await fixture(t);
  const now = 7 * 24 * HOUR;
  const points = Array.from({ length: 1024 }, (_, i) => ({
    t: START + (i < 200 ? i * 45 * MIN : now - (1024 - i) * MIN),
    status: i % 2 ? 'online' : 'offline',
    gap: i % 2 ? 'sleep-evidence' : null,
    sleepMs: i % 2 ? 15_000 : undefined,
    cpu: i % 2 ? 25 : null, memory: i % 2 ? 30 : null,
    disk: i % 2 ? { root: '/', total: 100, used: 70 } : null,
  }));

  for (const count of [3, 64]) {
    const pcs = Array.from({ length: count }, (_, i) => machine('機'.repeat(250) + i));
    await fs.writeFile(file, JSON.stringify({ version: 1, machines: pcs.map((pc) => [pc.id, points]) }));
    const result = await run()(now, ...pcs);
    assert.equal(result.machines.length, count);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 256 * 1024);
    for (const summary of result.machines) {
      assert.ok(summary.points.length <= 194);
      assert.ok(summary.points.some((p) => p.gap === 'sleep-evidence'));
      assert.ok(summary.points.some((p) => p.breakBefore));
      assert.ok(summary.eventCount > summary.points.length);
    }
  }
});
