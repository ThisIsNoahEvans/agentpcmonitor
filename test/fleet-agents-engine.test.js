import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createFleetAgents } from '../src/notify/fleetAgents.js';
import { fleetDigestLines, registerFleetDigest, registerLegacyDigest } from '../src/notify/fleetBridge.js';

const T0 = Date.parse('2026-03-02T09:00:00Z'); // a Monday, 09:00 UTC
const MIN = 60_000;
const env = { APM_DIGEST_TZ: 'UTC', APM_DIGEST_TIME: '08:00' };

const pc = (id, over = {}) => ({
  id, hostname: id === 'local' ? 'Host' : `PC ${id}`, status: 'online', seen: T0, threads: [],
  memory: { total: 100, used: 40 }, disk: { root: '/', total: 100, used: 40 }, ...over,
});
const thread = (id, state, over = {}) => ({ id, title: `Thread ${id}`, project: 'Proj', state, updatedAt: T0, url: `https://t3.example/${id}`, ...over });
const snap = (...pcs) => ({ pcs });

function setup(opts = {}) {
  const sent = [];
  const engine = createFleetAgents({ dataDir: null, notify: async (m) => { sent.push(m); }, env, now: T0, ...opts });
  return { engine, sent };
}

// Samples at each offset (minutes) and returns the final view.
async function run(engine, steps) {
  let view;
  for (const [min, s] of steps) view = await engine.sample(s, T0 + min * MIN);
  return view;
}

test('a waiting thread on another PC is pushed once with its direct link; the first sight is not news', async () => {
  const { engine, sent } = setup();
  // Already waiting when the monitor first sees the PC: shown, not pushed.
  await engine.sample(snap(pc('peer-0', { threads: [thread('a', 'waiting')] })), T0);
  await engine.sample(snap(pc('peer-0', { threads: [thread('a', 'waiting')] })), T0 + 30_000);
  assert.deepEqual(sent, []);

  // A new request afterwards is news.
  const s = snap(pc('peer-0', { threads: [thread('a', 'waiting'), thread('b', 'waiting')] }));
  await engine.sample(s, T0 + MIN);
  await engine.sample(s, T0 + MIN + 11_000); // past the 10 s grouping window
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, 'https://t3.example/b');
  assert.match(sent[0].title, /PC peer-0: needs you/);
  await engine.sample(s, T0 + 5 * MIN);
  assert.equal(sent.length, 1, 'not repeated');
});

test('the monitor’s own PC is shown but never pushed twice (the host notifier owns it)', async () => {
  const { engine, sent } = setup();
  await engine.sample(snap(pc('local')), T0);
  const s = snap(pc('local', { threads: [thread('x', 'waiting')] }));
  await engine.sample(s, T0 + MIN);
  const view = await engine.sample(s, T0 + MIN + 20_000);
  assert.deepEqual(sent, []);
  assert.equal(view.alerts[0].status, 'covered');
  assert.equal(view.inbox.length, 1);
  assert.equal(view.inbox[0].pcId, 'local');
});

test('several alerts for one PC become one grouped push; a burst across PCs becomes one summary', async () => {
  const { engine, sent } = setup();
  await engine.sample(snap(pc('a'), pc('b'), pc('c'), pc('d'), pc('e')), T0);
  const waiting = (ids) => ids.map((id) => thread(id, 'waiting', { url: `https://t3.example/${id}` }));
  await engine.sample(snap(pc('a', { threads: waiting(['1', '2', '3']) })), T0 + MIN);
  await engine.sample(snap(pc('a', { threads: waiting(['1', '2', '3']) })), T0 + MIN + 11_000);
  assert.equal(sent.length, 1);
  assert.match(sent[0].title, /PC a: 3 agents need you/);
  assert.equal(sent[0].tag, 'fleet-agents:input:a');
  assert.equal(sent[0].url, undefined, 'a group points at the dashboard, not one thread');

  sent.length = 0;
  const burst = snap(...['a', 'b', 'c', 'd', 'e'].map((id) => pc(id, { threads: waiting([`${id}1`]) })));
  await engine.sample(burst, T0 + 10 * MIN);
  await engine.sample(burst, T0 + 10 * MIN + 11_000);
  assert.equal(sent.length, 1);
  assert.match(sent[0].title, /^\d+ fleet alerts$/);
});

test('approvals and questions are told apart using the T3 request records', async () => {
  const { engine } = setup();
  const ext = (requests) => ({ agents: { v: 1, at: T0, platform: 'linux', t3: { available: true, reason: '' }, runs: [], requests } });
  await engine.sample(snap(pc('p')), T0);
  const view = await engine.sample(snap(pc('p', {
    threads: [thread('q', 'waiting'), thread('a', 'waiting'), thread('n', 'waiting')],
    extensions: ext([{ id: 'r1', threadId: 'q', kind: 'user_input', at: T0 + MIN }, { id: 'r2', threadId: 'a', kind: 'command_approval', at: T0 + MIN }]),
  })), T0 + MIN);
  const kinds = Object.fromEntries(view.inbox.map((i) => [i.threadId, i.kind]));
  assert.deepEqual(kinds, { q: 'question', a: 'approval', n: 'input' });
});

test('a stalled thread alerts once, clears when it moves, and can alert again', async () => {
  const { engine, sent } = setup();
  const at = (updatedAt) => snap(pc('p', { threads: [thread('t', 'running', { updatedAt })] }));
  await engine.sample(at(T0), T0);
  await engine.sample(at(T0), T0 + 14 * MIN);
  assert.equal(sent.length, 0);
  await engine.sample(at(T0), T0 + 16 * MIN);
  await engine.sample(at(T0), T0 + 17 * MIN);
  assert.equal(sent.length, 1);
  assert.match(sent[0].title, /looks stalled/);
  await engine.sample(at(T0), T0 + 40 * MIN);
  assert.equal(sent.length, 1);
  await engine.sample(at(T0 + 41 * MIN), T0 + 41 * MIN); // moved
  await engine.sample(at(T0 + 41 * MIN), T0 + 70 * MIN); // idle again
  await engine.sample(at(T0 + 41 * MIN), T0 + 71 * MIN);
  assert.equal(sent.length, 2);
});

test('threads without an update time are never called stalled, and say so', async () => {
  const { engine, sent } = setup();
  const s = snap(pc('p', { threads: [thread('t', 'running', { updatedAt: undefined })] }));
  await engine.sample(s, T0);
  const view = await engine.sample(s, T0 + 3 * 60 * MIN);
  assert.equal(sent.length, 0);
  assert.equal(view.inbox.length, 0);
  assert.equal(view.machines[0].signals.stalled.state, 'unavailable');
});

test('disconnects wait out a blip, notify once, and report the recovery', async () => {
  const { engine, sent } = setup();
  const up = snap(pc('p'));
  const down = snap(pc('p', { status: 'offline' }));
  await engine.sample(up, T0);
  await engine.sample(down, T0 + 15_000);
  await engine.sample(up, T0 + 30_000); // a blip under the hold
  await engine.sample(down, T0 + 60_000);
  await engine.sample(down, T0 + 100_000);
  assert.equal(sent.length, 0);
  await engine.sample(down, T0 + 130_000);
  await engine.sample(down, T0 + 145_000);
  assert.equal(sent.length, 1);
  assert.match(sent[0].title, /PC p stopped responding/);
  await engine.sample(down, T0 + 10 * MIN);
  assert.equal(sent.length, 1);
  await engine.sample(up, T0 + 11 * MIN);
  await engine.sample(up, T0 + 11 * MIN + 12_000);
  assert.match(sent[1].title, /PC p is back/);
});

test('connecting machines are unknown, not down; the host is never reported disconnected', async () => {
  const { engine, sent } = setup();
  const s = snap(pc('p', { status: 'connecting', threads: undefined }), pc('local', { status: 'offline' }));
  await run(engine, [[0, s], [5, s], [20, s]]);
  assert.deepEqual(sent, []);
});

test('an unreachable PC keeps its last-known inbox items, marked stale, and does not re-alert on return', async () => {
  const { engine, sent } = setup();
  const waiting = (status) => snap(pc('p', { status, threads: [thread('t', 'waiting')] }));
  await engine.sample(snap(pc('p')), T0);
  await engine.sample(waiting('online'), T0 + MIN);
  await engine.sample(waiting('online'), T0 + MIN + 11_000);
  assert.equal(sent.length, 1);
  const view = await engine.sample(waiting('stale'), T0 + 2 * MIN);
  assert.equal(view.inbox[0].stale, true);
  await engine.sample(waiting('online'), T0 + 3 * MIN);
  await engine.sample(waiting('online'), T0 + 3 * MIN + 15_000);
  assert.equal(sent.filter((m) => /needs you/.test(m.title)).length, 1);
});

test('sustained memory, thermal, disk and battery warnings fire after their holds, once', async () => {
  const { engine, sent } = setup();
  const hot = snap(pc('p', {
    memory: { total: 100, used: 95 }, disk: { root: 'C:', total: 100, used: 91 },
    thermal: 'serious', battery: { percent: 12, charging: false },
  }));
  await engine.sample(hot, T0);
  await engine.sample(hot, T0 + 90_000);
  assert.deepEqual(sent, [], 'nothing before the holds');
  await engine.sample(hot, T0 + 2 * MIN + 1000); // disk 60 s, battery 60 s, memory 120 s
  await engine.sample(hot, T0 + 2 * MIN + 15_000);
  assert.equal(sent.length, 1);
  assert.match(sent[0].title, /PC p: 3 resource warnings/);
  await engine.sample(hot, T0 + 5 * MIN + 1000); // thermal 300 s
  await engine.sample(hot, T0 + 5 * MIN + 15_000);
  assert.equal(sent.length, 2);
  assert.match(sent[1].title, /running hot/);
  await engine.sample(hot, T0 + 30 * MIN);
  assert.equal(sent.length, 2);
});

test('a critical level replaces its own warning, and a brief spike never fires', async () => {
  const { engine, sent } = setup();
  const disk = (used) => snap(pc('p', { disk: { root: '/', total: 100, used } }));
  await run(engine, [[0, disk(50)], [1, disk(97)], [1.5, disk(50)], [2, disk(97)]]);
  assert.deepEqual(sent, []);
  await engine.sample(disk(97), T0 + 2 * MIN + 31_000);
  await engine.sample(disk(97), T0 + 2 * MIN + 45_000);
  assert.equal(sent.length, 1);
  assert.match(sent[0].title, /disk almost full/);
  assert.equal(sent.filter((m) => /filling up/.test(m.title)).length, 0);
});

test('missing readings stay missing: no battery, no thermal, no pressure never raise or read as fine', async () => {
  const { engine, sent } = setup();
  const bare = snap(pc('p', { memory: undefined, disk: undefined, battery: { percent: 3 } }));
  const view = await run(engine, [[0, bare], [30, bare]]);
  assert.deepEqual(sent, []);
  const m = view.machines[0];
  assert.equal(m.readings.memory, null);
  assert.equal(m.readings.thermal, null);
  assert.equal(m.readings.battery, null, 'percent without a charging flag is not judged');
  assert.equal(m.signals.thermal.state, 'unavailable');
  assert.equal(m.signals.battery.state, 'unavailable');
  assert.match(m.signals.thermal.note, /OS/);
});

test('memory pressure from the OS is preferred; usage is the labelled fallback', async () => {
  const { engine } = setup();
  const view = await engine.sample(snap(
    pc('mac', { memory: { total: 100, used: 20, pressure: 'critical' } }),
    pc('lin', { memory: { total: 100, used: 20 } }),
  ), T0);
  const [mac, lin] = view.machines;
  assert.equal(mac.readings.memory.state, 'critical');
  assert.equal(mac.signals.memory.state, 'available');
  assert.equal(lin.readings.memory.state, 'ok');
  assert.equal(lin.signals.memory.state, 'partial');
});

test('quiet hours hold ordinary alerts, let critical ones through, and leave a record', async () => {
  const { engine, sent } = setup();
  await engine.action({ role: 'admin', now: T0, body: { op: 'quiet', quiet: { enabled: true, start: '08:00', end: '10:00', tz: 'UTC' } } });
  await engine.sample(snap(pc('p')), T0);
  const waiting = snap(pc('p', { threads: [thread('t', 'waiting')], disk: { root: '/', total: 100, used: 98 } }));
  await engine.sample(waiting, T0 + MIN);
  await engine.sample(waiting, T0 + 2 * MIN);
  await engine.sample(waiting, T0 + 3 * MIN);
  assert.equal(sent.length, 1, 'only the critical disk alert');
  assert.match(sent[0].title, /disk almost full/);
  const view = await engine.sample(waiting, T0 + 4 * MIN);
  const held = view.alerts.find((a) => /needs you/.test(a.title));
  assert.equal(held.status, 'held');
  assert.equal(held.reason, 'quiet hours');
  assert.equal(view.inbox.length, 1, 'the inbox is unaffected by quiet hours');
});

test('snoozing a machine or a category holds its alerts; "off" resumes', async () => {
  const { engine, sent } = setup();
  await engine.action({ role: 'admin', now: T0, body: { op: 'snooze', target: 'pc:p', until: '1h' } });
  await engine.sample(snap(pc('p'), pc('q')), T0);
  const s = snap(pc('p', { threads: [thread('a', 'waiting')] }), pc('q', { threads: [thread('b', 'waiting')] }));
  await engine.sample(s, T0 + MIN);
  await engine.sample(s, T0 + 2 * MIN);
  assert.equal(sent.length, 1);
  assert.match(sent[0].title, /PC q/);
  const r = await engine.action({ role: 'admin', now: T0 + 3 * MIN, body: { op: 'snooze', target: 'pc:p', until: 'off' } });
  assert.equal(r.ok, true);
  assert.deepEqual(r.settings.snoozes, {});
});

test('state survives a restart without repeating notifications', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'apm-fleet-'));
  try {
    const sent = [];
    const make = () => createFleetAgents({ dataDir, notify: async (m) => { sent.push(m); }, env, now: T0 });
    const first = make();
    await first.sample(snap(pc('p')), T0);
    const s = snap(pc('p', { threads: [thread('t', 'waiting')], disk: { root: '/', total: 100, used: 98 } }));
    await first.sample(s, T0 + MIN);
    await first.sample(s, T0 + 2 * MIN);
    await first.flush();
    const count = sent.length;
    assert.ok(count >= 1);

    const second = make();
    await second.sample(s, T0 + 10 * MIN);
    await second.sample(s, T0 + 12 * MIN);
    assert.equal(sent.length, count);
    const file = JSON.parse(await fs.readFile(path.join(dataDir, 'fleet-agents.json'), 'utf8'));
    assert.equal(file.v, 1);
    assert.equal((await fs.stat(path.join(dataDir, 'fleet-agents.json'))).mode & 0o077, 0, 'owner-only');
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('a corrupt state file is ignored, not fatal', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'apm-fleet-'));
  try {
    await fs.writeFile(path.join(dataDir, 'fleet-agents.json'), '{not json');
    const engine = createFleetAgents({ dataDir, notify: async () => {}, env, now: T0 });
    const view = await engine.sample(snap(pc('p')), T0);
    assert.equal(view.machines.length, 1);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('run outcomes: failures and long runs notify; short successes and old history do not', async () => {
  const { engine, sent } = setup();
  const run = (id, status, endedAt, ranMin, over = {}) => ({
    id, threadId: `th-${id}`, status, title: `Run ${id}`, project: 'Proj', startedAt: endedAt - ranMin * MIN, endedAt, ...over,
  });
  const ext = (runs) => ({ agents: { v: 1, at: T0, platform: 'linux', t3: { available: true, reason: '' }, runs, requests: [] } });
  const old = run('old', 'failed', T0 - 3 * 3_600_000, 5);
  await engine.sample(snap(pc('p', { extensions: ext([old]) })), T0);
  const runs = [old, run('ok', 'completed', T0 + 2 * MIN, 9), run('quick', 'completed', T0 + 2 * MIN, 1), run('bad', 'failed', T0 + 3 * MIN, 1, { url: 'https://t3.example/bad' })];
  const s = snap(pc('p', { extensions: ext(runs) }));
  await engine.sample(s, T0 + 4 * MIN);
  const view = await engine.sample(s, T0 + 4 * MIN + 11_000);
  assert.equal(sent.length, 1, 'one grouped push for finished + failed');
  assert.match(sent[0].title, /2 agent runs ended/);
  assert.equal(view.inbox.filter((i) => i.kind === 'failed').length, 2, 'failures stay in the inbox until dismissed');
  assert.ok(view.timeline.some((e) => e.id.includes('old')), 'history still fills the timeline');

  const failed = view.inbox.find((i) => i.id.includes(':bad:'));
  assert.equal(failed.url, 'https://t3.example/bad');
  const r = await engine.action({ role: 'admin', now: T0 + 5 * MIN, body: { op: 'ack', id: failed.id } });
  assert.equal(r.ok, true);
  const after = await engine.sample(s, T0 + 6 * MIN);
  assert.equal(after.inbox.find((i) => i.id === failed.id), undefined);
});

test('without run records, a thread ending is reported as ended with the outcome marked unknown', async () => {
  const { engine, sent } = setup();
  const running = snap(pc('p', { threads: [thread('t', 'running', { updatedAt: T0 })] }));
  await engine.sample(running, T0);
  const updated = snap(pc('p', { threads: [thread('t', 'running', { updatedAt: T0 + 9 * MIN })] }));
  await engine.sample(updated, T0 + 10 * MIN);
  await engine.sample(snap(pc('p')), T0 + 11 * MIN);
  await engine.sample(snap(pc('p')), T0 + 11 * MIN + 12_000);
  assert.equal(sent.length, 1);
  assert.match(sent[0].body, /outcome unknown/);
  const view = await engine.sample(snap(pc('p')), T0 + 12 * MIN);
  assert.equal(view.machines[0].signals.completion.state, 'partial');
});

test('untrusted names and links are cleaned: only web links survive', async () => {
  const { engine } = setup();
  const view = await engine.sample(snap(pc('p', {
    hostname: 'Evil\u0000<img src=x onerror=1>',
    threads: [thread('t', 'waiting', { url: 'javascript:alert(1)', title: 'x'.repeat(500) }), thread('u', 'waiting', { url: 'file:///etc/passwd' })],
  })), T0);
  assert.ok(view.inbox.every((i) => i.url === null));
  assert.ok(view.inbox.every((i) => i.title.length <= 120));
  assert.ok(!view.machines[0].name.includes('\u0000'));
});

test('malformed snapshots never throw', async () => {
  const { engine } = setup();
  for (const bad of [null, {}, { pcs: null }, { pcs: [null, 7, { id: 'a', threads: 'nope', extensions: { agents: { v: 1, t3: 4, runs: 'x' } } }] }]) {
    const view = await engine.sample(bad, T0);
    assert.ok(Array.isArray(view.machines));
  }
});

test('actions: viewers cannot change settings; admins can; input is validated', async () => {
  const { engine } = setup();
  const viewer = await engine.action({ role: 'viewer', body: { op: 'snooze', target: 'all', until: '1h' }, now: T0 });
  assert.equal(viewer.ok, false);
  assert.match(viewer.error, /Admin/);
  assert.equal((await engine.action({ role: 'viewer', body: { op: 'state' }, now: T0 })).canEdit, false);
  assert.equal((await engine.action({ role: 'admin', body: { op: 'state' }, now: T0 })).canEdit, true);
  assert.equal((await engine.action({ role: 'admin', body: { op: 'rm -rf' }, now: T0 })).ok, false);
  assert.equal((await engine.action({ role: 'admin', body: { op: 'snooze', target: '../x', until: '1h' }, now: T0 })).ok, false);
  assert.equal((await engine.action({ role: 'admin', body: { op: 'snooze', target: 'all', until: '9y' }, now: T0 })).ok, false);
  assert.equal((await engine.action({ role: 'admin', body: { op: 'quiet', quiet: { enabled: true, start: '25:00', end: '07:00', tz: 'UTC' } }, now: T0 })).ok, false);
  assert.equal((await engine.action({ role: 'admin', body: { op: 'summaries', morning: { time: '8am' } }, now: T0 })).ok, false);
  const ok = await engine.action({ role: 'admin', body: { op: 'summaries', morning: { enabled: true, time: '07:30', tz: 'Europe/London' } }, now: T0 });
  assert.equal(ok.settings.summaries.morning.time, '07:30');
});

test('the morning summary is sent once at its time, with a catch-up and no repeat', async () => {
  const { engine, sent } = setup();
  const s = snap(pc('p'), pc('q'));
  await engine.sample(s, T0); // Monday 09:00; 08:00 already passed at install
  assert.deepEqual(sent, []);
  const waiting = snap(pc('p', { threads: [thread('t', 'waiting')] }), pc('q', { status: 'offline' }));
  await engine.sample(waiting, T0 + 10 * MIN);
  await engine.sample(waiting, T0 + 12 * MIN);
  await engine.sample(waiting, T0 + 50 * MIN); // the 30 minute reminder
  await engine.sample(waiting, T0 + 51 * MIN);
  sent.length = 0;
  const next = T0 + 23 * 3_600_000 + 5 * MIN; // Tuesday 08:05
  await engine.sample(waiting, next);
  const summaries = () => sent.filter((m) => m.title === 'Fleet morning summary');
  assert.equal(summaries().length, 1);
  assert.match(summaries()[0].body, /Waiting for you now: 1 thread/);
  assert.match(summaries()[0].body, /Not responding now: PC q/);
  await engine.sample(waiting, next + 30 * MIN);
  assert.equal(summaries().length, 1);
});

test('the overnight summary reports what quiet hours held, and merges with a close morning summary', async () => {
  const { engine, sent } = setup();
  await engine.action({ role: 'admin', now: T0, body: { op: 'quiet', quiet: { enabled: true, start: '22:00', end: '07:00', tz: 'UTC' } } });
  await engine.action({ role: 'admin', now: T0, body: { op: 'summaries', morning: { enabled: true, time: '08:00', tz: 'UTC' } } });
  await engine.sample(snap(pc('p')), T0);
  const night = T0 + 14 * 3_600_000; // 23:00
  await engine.sample(snap(pc('p')), night);
  const waiting = snap(pc('p', { threads: [thread('t', 'waiting')] }));
  await engine.sample(waiting, night + MIN);
  await engine.sample(waiting, night + 2 * MIN);
  await engine.sample(waiting, night + 40 * MIN); // its reminder, also held
  assert.equal(sent.length, 0, 'held overnight');

  // 07:30: wake, but the morning summary at 08:00 will carry it.
  await engine.sample(waiting, T0 + 22.5 * 3_600_000);
  assert.equal(sent.length, 0);
  await engine.sample(waiting, T0 + 23 * 3_600_000 + MIN);
  assert.equal(sent.length, 1);
  assert.match(sent[0].body, /Held back 2 alerts while you were away/);
  assert.match(sent[0].body, /Agents asked for you 1 time/);
});

test('the overnight summary stands alone when the morning summary is far from waking', async () => {
  const { engine, sent } = setup();
  await engine.action({ role: 'admin', now: T0, body: { op: 'quiet', quiet: { enabled: true, start: '22:00', end: '05:00', tz: 'UTC' } } });
  await engine.sample(snap(pc('p')), T0);
  const night = T0 + 14 * 3_600_000;
  const waiting = snap(pc('p', { threads: [thread('t', 'waiting')] }));
  await engine.sample(snap(pc('p')), night);
  await engine.sample(waiting, night + MIN);
  await engine.sample(waiting, T0 + 20.2 * 3_600_000); // 05:12
  assert.equal(sent.length, 1);
  assert.equal(sent[0].title, 'Overnight summary');
  assert.match(sent[0].body, /Held back 1 alert/);
  await engine.sample(waiting, T0 + 20.5 * 3_600_000);
  assert.equal(sent.filter((m) => m.title === 'Overnight summary').length, 1, 'once');
});

test('with the host’s daily digest on, the fleet adds lines to it instead of sending a second summary', async () => {
  registerLegacyDigest(() => true);
  try {
    const { engine, sent } = setup();
    registerFleetDigest((now) => engine.digestLines(now));
    await engine.sample(snap(pc('local'), pc('p')), T0);
    const down = snap(pc('local', { threads: [thread('x', 'waiting')] }), pc('p', { status: 'offline' }));
    for (const m of [10, 12, 14]) await engine.sample(down, T0 + m * MIN);
    sent.length = 0;
    await engine.sample(down, T0 + 23 * 3_600_000 + 5 * MIN);
    assert.equal(sent.filter((m) => /summary/i.test(m.title)).length, 0);
    const lines = fleetDigestLines(T0 + 23 * 3_600_000 + 5 * MIN);
    assert.ok(lines.some((l) => /Disconnected: PC p/.test(l)));
    assert.ok(!lines.some((l) => /Host/.test(l)), 'the host’s own events stay in the host digest');
  } finally {
    registerLegacyDigest(null);
    registerFleetDigest(null);
  }
});

test('no push channel: alerts are recorded as not sent rather than lost or thrown', async () => {
  const engine = createFleetAgents({ dataDir: null, notify: null, env, now: T0 });
  await engine.sample(snap(pc('p')), T0);
  const view = await engine.sample(snap(pc('p', { threads: [thread('t', 'waiting')] })), T0 + MIN);
  assert.equal(view.alerts[0].status, 'not-sent');
});

test('a failing push is recorded once and not retried into a loop', async () => {
  let calls = 0;
  const engine = createFleetAgents({ dataDir: null, notify: async () => { calls++; throw new Error('down'); }, env, now: T0 });
  const quiet = console.error;
  console.error = () => {};
  try {
    await engine.sample(snap(pc('p')), T0);
    const s = snap(pc('p', { threads: [thread('t', 'waiting')] }));
    await engine.sample(s, T0 + MIN);
    const view = await engine.sample(s, T0 + MIN + 11_000);
    await engine.sample(s, T0 + 5 * MIN);
    assert.equal(calls, 1);
    assert.equal(view.alerts[0].status, 'failed');
  } finally {
    console.error = quiet;
  }
});

test('answering a wait does not log the continuing thread as a new start', async () => {
  const { engine } = setup();
  await engine.sample(snap(pc('p')), T0);
  await engine.sample(snap(pc('p', { threads: [thread('t', 'running')] })), T0 + MIN);
  await engine.sample(snap(pc('p', { threads: [thread('t', 'waiting')] })), T0 + 2 * MIN);
  const view = await engine.sample(snap(pc('p', { threads: [thread('t', 'running')] })), T0 + 3 * MIN);
  const types = view.timeline.map((e) => e.type);
  assert.equal(types.filter((t) => t === 'started').length, 1);
  assert.ok(types.includes('resolved'));
});

test('the host’s own rules cover memory use and disk on the local PC, but not stall percentages', async () => {
  const { engine, sent } = setup();
  const psi = snap(pc('local', { memory: { total: 100, used: 20, pressure: { someAvg10Pct: 30, fullAvg10Pct: 0 } }, disk: { root: '/', total: 100, used: 98 } }));
  await engine.sample(psi, T0);
  await engine.sample(psi, T0 + 3 * MIN);
  const view = await engine.sample(psi, T0 + 3 * MIN + 12_000);
  const by = Object.fromEntries(view.alerts.map((a) => [/disk/.test(a.title) ? 'disk' : 'memory', a.status]));
  assert.equal(by.disk, 'covered');
  assert.equal(by.memory, 'sent');
  assert.equal(sent.length, 1);
  assert.match(sent[0].title, /memory/);
});

test('with deferred delivery a slow push never holds up the sample', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const sent = [];
  const engine = createFleetAgents({ dataDir: null, notify: async (m) => { await gate; sent.push(m); }, env, now: T0, deferDelivery: true });
  await engine.sample(snap(pc('p')), T0);
  const s = snap(pc('p', { threads: [thread('t', 'waiting')] }));
  await engine.sample(s, T0 + MIN);
  const view = await engine.sample(s, T0 + MIN + 11_000); // returns while the push is still pending
  assert.equal(sent.length, 0);
  assert.equal(view.inbox.length, 1);
  release();
  await engine.settled();
  assert.equal(sent.length, 1);
});

test('dismissal ids are validated and cannot reach object internals', async () => {
  const { engine } = setup();
  for (const id of ['__proto__', '', 'a b', 'x'.repeat(300), 5, null]) {
    assert.equal((await engine.action({ role: 'admin', body: { op: 'ack', id }, now: T0 })).ok, false, String(id));
  }
  assert.equal((await engine.action({ role: 'admin', body: { op: 'ack', id: 'run:peer-ab12:r1:failed' }, now: T0 })).ok, true);
  const view = await engine.sample({ pcs: [{ id: '__proto__', hostname: 'x', status: 'online' }, pc('p')] }, T0);
  assert.deepEqual(view.machines.map((m) => m.id), ['p']);
});
