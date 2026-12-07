import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHealthTracker, treeStats } from '../src/collectors/agentHealth.js';
import { createEngine } from '../src/notify/engine.js';

const T0 = Date.parse('2026-01-01T12:00:00Z');
const cfg = { stuckSec: 900, cpuPct: 400, cpuSec: 300, rssBytes: 8 * 1024 ** 3, rssSec: 60, procs: 200, growth: 100, growthSec: 60 };
const GB = 1024 ** 3;

const fakeProcs = (children, each = { cpuPct: 1, rssBytes: 1e6 }) => [
  { pid: 1, ppid: 0, cpuPct: 0, rssBytes: 1e6 },
  { pid: 10, ppid: 1, cpuPct: 2, rssBytes: 5e6 },
  ...Array.from({ length: children }, (_, i) => ({ pid: 100 + i, ppid: 10, ...each })),
];

test('treeStats sums descendants and ignores unrelated processes', () => {
  const t = treeStats(10, [...fakeProcs(3), { pid: 999, ppid: 1, cpuPct: 50, rssBytes: 1e9 }]);
  assert.equal(t.procs, 4);
  assert.equal(t.cpuPct, 5);
  assert.equal(t.rssBytes, 8e6);
});

const agent = (tree) => ({ pid: 10, workspace: 'proj / wt', provider: 'Claude', tree });

test('sustained CPU raises runaway only after the hold', () => {
  const tr = createHealthTracker(cfg);
  const hot = { procs: 5, cpuPct: 600, rssBytes: 1e9 };
  assert.deepEqual(tr.update({ agents: [agent(hot)], now: T0 }).runaway, []);
  assert.deepEqual(tr.update({ agents: [agent(hot)], now: T0 + 299_000 }).runaway, []);
  const r = tr.update({ agents: [agent(hot)], now: T0 + 300_000 }).runaway;
  assert.deepEqual(r.map((x) => x.kind), ['cpu']);
  // A dip resets the clock.
  tr.update({ agents: [agent({ ...hot, cpuPct: 10 })], now: T0 + 310_000 });
  assert.deepEqual(tr.update({ agents: [agent(hot)], now: T0 + 320_000 }).runaway, []);
});

test('large resident memory and process growth are flagged', () => {
  const tr = createHealthTracker(cfg);
  const a = agent({ procs: 5, cpuPct: 1, rssBytes: 9 * GB });
  tr.update({ agents: [a], now: T0 });
  assert.deepEqual(tr.update({ agents: [a], now: T0 + 60_000 }).runaway.map((x) => x.kind), ['rss']);

  const g = createHealthTracker(cfg);
  g.update({ agents: [agent({ procs: 5, cpuPct: 1, rssBytes: 1 })], now: T0 });
  g.update({ agents: [agent({ procs: 60, cpuPct: 1, rssBytes: 1 })], now: T0 + 20_000 });
  const out = g.update({ agents: [agent({ procs: 140, cpuPct: 1, rssBytes: 1 })], now: T0 + 40_000 }).runaway;
  assert.deepEqual(out.map((x) => x.kind), ['procs']);
});

test('a slowly growing, healthy tree is left alone', () => {
  const tr = createHealthTracker(cfg);
  for (let i = 0; i < 10; i++) {
    const r = tr.update({ agents: [agent({ procs: 5 + i, cpuPct: 20, rssBytes: GB })], now: T0 + i * 10_000 });
    assert.deepEqual(r.runaway, []);
  }
});

test('stuck needs a running thread with no recent activity', () => {
  const tr = createHealthTracker(cfg);
  const runs = [
    { id: 'a', title: 'Old', project: 'P', updatedAt: new Date(T0 - 20 * 60_000).toISOString() },
    { id: 'b', title: 'Fresh', project: 'P', updatedAt: new Date(T0 - 60_000).toISOString() },
  ];
  const r = tr.update({ runs, now: T0 });
  assert.deepEqual(r.stuck.map((x) => [x.id, x.idleMin]), [['a', 20]]);
});

const snap = (health) => ({
  system: { cpu: { usagePct: 10, loadAvg: [1, 1, 1] }, memory: { usedPct: 30, swapPct: 0, available: 2e10 } },
  hardware: { gpu: { available: false }, sensors: [] },
  t3: { service: { active: true, state: 'active' }, health },
  storage: { filesystems: [] }, limits: { accounts: [] }, runners: { runners: [] }, docker: { available: true, problems: [] },
});
const stuck = (id) => ({ id, title: `T${id}`, project: 'P', idleMin: 20 });

test('alerts fire once and fire again after recovering', () => {
  const engine = createEngine(null, { now: T0 });
  const s = { stuck: [stuck('a')], runaway: [{ pid: 10, kind: 'cpu', workspace: 'w', detail: '500% CPU' }] };
  const first = engine.evaluate(snap(s), [], { now: T0 });
  assert.deepEqual(first.map((a) => a.category), ['agent-health', 'agent-health']);
  assert.equal(engine.evaluate(snap(s), [], { now: T0 + 5000 }).length, 0);
  engine.evaluate(snap({ stuck: [], runaway: [] }), [], { now: T0 + 10_000 });
  assert.equal(engine.evaluate(snap(s), [], { now: T0 + 15_000 }).length, 2);
});
