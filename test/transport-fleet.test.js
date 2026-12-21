import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { cleanReport, createCompanionHub, ONLINE_MS, STALE_MS, statusFor } from '../src/transport/companions.js';
import { attachExtensions, createCollectLoop, createSampler, loadFleetModules, toJson } from '../src/transport/extensions.js';
import { checkHostUrl, parseAllowList } from '../src/transport/companion.js';
import { createFleetNotify } from '../src/transport/push.js';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const ID = '0b7c8f0e-1111-4222-8333-944455556666';

function hubAt(t, paired = [{ id: ID, label: 'Laptop' }]) {
  const clock = { t };
  const audits = [];
  const hub = createCompanionHub({ listPaired: () => paired, now: () => clock.t, audit: (e) => audits.push(e) });
  return { hub, clock, audits, paired };
}

test('companion status moves connecting -> online -> stale -> offline', () => {
  assert.equal(statusFor(0, 1), 'connecting');
  assert.equal(statusFor(1000, 1000 + ONLINE_MS), 'online');
  assert.equal(statusFor(1000, 1001 + ONLINE_MS), 'stale');
  assert.equal(statusFor(1000, 1001 + STALE_MS), 'offline');
  const { hub, clock } = hubAt(10_000);
  assert.deepEqual(hub.pcs().map((p) => [p.id, p.status, p.hostname, 'seen' in p]), [[`c-${ID}`, 'connecting', 'Laptop', false]]);
  hub.report(ID, { pc: { hostname: 'laptop', cpu: 5, id: 'local', status: 'online', seen: 1 }, extensions: { health: { ok: 1 } } });
  let [pc] = hub.pcs();
  assert.equal(pc.id, `c-${ID}`, 'reports cannot choose their id');
  assert.equal(pc.status, 'online');
  assert.equal(pc.seen, 10_000);
  assert.equal(pc.transport, 'companion');
  assert.deepEqual(pc.extensions, { health: { ok: 1 } });
  clock.t += STALE_MS + 1;
  [pc] = hub.pcs();
  assert.equal(pc.status, 'offline');
  assert.equal(pc.cpu, 5, 'last report kept, dated by seen');
});

test('reports keep extensions when omitted and ask for them after a host restart', () => {
  const { hub } = hubAt(1);
  assert.deepEqual(hub.report(ID, { pc: { hostname: 'x' } }), { needExtensions: true });
  assert.deepEqual(hub.report(ID, { pc: { hostname: 'x' }, extensions: { health: [1] } }), { needExtensions: false });
  hub.report(ID, { pc: { hostname: 'x' } });
  assert.deepEqual(hub.pcs()[0].extensions, { health: [1] });
  assert.throws(() => cleanReport({ pc: { cpu: 1 } }), /hostname/);
  assert.throws(() => cleanReport({ pc: [] }));
  assert.equal(cleanReport({ pc: { hostname: 'x' }, extensions: { 'Bad Name': 1 } }).extensions['Bad Name'], undefined);
});

test('revoked companions disappear from the fleet at once', () => {
  const { hub, paired } = hubAt(1);
  hub.report(ID, { pc: { hostname: 'x' } });
  paired.length = 0;
  assert.deepEqual(hub.pcs(), []);
});

test('merge keeps local first, dedupes SSH peers and falls back to SSH while the companion is away', () => {
  const { hub, clock } = hubAt(100_000);
  const local = { id: 'local', hostname: 'hub', status: 'online' };
  const peer = { id: 'peer-0', hostname: 'Laptop.lan', status: 'online', cpu: 40, seen: 99_000 };
  const other = { id: 'peer-1', hostname: 'builder', status: 'offline' };
  hub.report(ID, { pc: { hostname: 'laptop', cpu: 7 } });
  let pcs = hub.merge([local, peer, other]);
  assert.deepEqual(pcs.map((p) => p.id), ['local', 'peer-1', `c-${ID}`]);
  assert.equal(pcs[2].cpu, 7);
  clock.t += ONLINE_MS + 1; // companion asleep or blocked; SSH still answers
  pcs = hub.merge([local, peer, other]);
  const fallback = pcs.find((p) => p.id === `c-${ID}`);
  assert.equal(fallback.transport, 'ssh');
  assert.equal(fallback.cpu, 40);
  assert.equal(fallback.status, 'online');
  assert.equal(fallback.companion.status, 'stale');
  assert.equal(pcs.filter((p) => p.hostname?.toLowerCase().startsWith('laptop')).length, 1);
});

test('remote commands only reach online companions that allowed that module, and are audited', async () => {
  const { hub, clock, audits } = hubAt(1_000);
  await assert.rejects(hub.send('c-' + ID, 'health', {}), /not online/);
  await assert.rejects(hub.send('peer-0', 'health', {}), /Not a paired/);
  hub.report(ID, { pc: { hostname: 'x' }, commands: ['management'] });
  await assert.rejects(hub.send('c-' + ID, 'health', {}), /not enabled/);
  await assert.rejects(hub.send('c-' + ID, 'management', { big: 'x'.repeat(70_000) }), /too large/);

  const pending = hub.send('c-' + ID, 'management', { op: 'ping' }, { actor: 'k1' });
  const cmds = await hub.waitForCommands(ID, 1000);
  assert.equal(cmds.length, 1);
  assert.equal(cmds[0].name, 'management');
  assert.equal(hub.result(ID, { id: 'unknown', ok: true }), false);
  assert.equal(hub.result('ffffffff-1111-4222-8333-944455556666', { id: cmds[0].id, ok: true }), false, 'other companion');
  assert.ok(hub.result(ID, { id: cmds[0].id, ok: true, result: { pong: 1 } }));
  assert.deepEqual(await pending, { pong: 1 });

  const waiting = hub.waitForCommands(ID, 5000);
  const second = hub.send('c-' + ID, 'management', { op: 'x' }, { timeoutMs: 20 });
  assert.equal((await waiting).length, 1, 'long poll is woken by a new command');
  await assert.rejects(second, /did not answer/);
  clock.t += 1;
  assert.ok(audits.some((a) => a.ok === true && a.actor === 'k1'));
  assert.ok(audits.every((a) => !('payload' in a)), 'payloads stay out of the audit log');
});

test('fleet modules: absent files are skipped, broken ones are reported', async () => {
  const logs = [];
  const ok = await loadFleetModules({ dir: path.join(fixtures, 'fleet-ok'), log: (m) => logs.push(m) });
  assert.deepEqual([...ok.modules.keys()], ['health', 'management']);
  assert.deepEqual(ok.errors, {});
  // Written at runtime: a throwing file under test/ would be run by node --test discovery.
  const brokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-fleet-broken-'));
  fs.writeFileSync(path.join(brokenDir, 'agents.js'), "throw new Error('boom at import');\n");
  const broken = await loadFleetModules({ dir: brokenDir, log: (m) => logs.push(m) });
  fs.rmSync(brokenDir, { recursive: true, force: true });
  assert.equal(broken.modules.size, 0);
  assert.match(broken.errors.agents, /boom/);
  assert.ok(logs.some((l) => l.includes('agents.js failed')));
  const none = await loadFleetModules({ dir: path.join(fixtures, 'does-not-exist') });
  assert.equal(none.modules.size, 0);
});

test('collect runs off the hot path and keeps the last good value; sample is bounded', async () => {
  let fail = false;
  const mods = new Map([
    ['health', { collect: async ({ pc }) => { if (fail) throw new Error('nope'); return { host: pc.hostname }; } }],
    ['history', { collect: async () => undefined }],
    ['agents', { sample: () => new Promise(() => {}) }],
    ['analytics', { sample: async ({ snapshot }) => ({ n: snapshot.pcs.length }) }],
  ]);
  const loop = createCollectLoop(mods, { getPc: () => ({ hostname: 'hub' }), log: () => {} });
  await loop.runOnce();
  assert.deepEqual(loop.values(), { health: { host: 'hub' } });
  fail = true;
  await loop.runOnce();
  assert.deepEqual(loop.values(), { health: { host: 'hub' } });
  assert.deepEqual(attachExtensions({ id: 'local' }, loop.values()).extensions, { health: { host: 'hub' } });
  assert.deepEqual(attachExtensions({ id: 'local' }, {}), { id: 'local' }, 'no key when nothing collected');

  const sampler = createSampler(mods, { dataDirFor: () => '/tmp/x', notifyFor: () => async () => ({}), timeoutMs: 30, log: () => {}, loadErrors: { management: 'failed to load: x' } });
  const t0 = Date.now();
  const fleet = await sampler.sample({ pcs: [{}, {}] });
  assert.ok(Date.now() - t0 < 500, 'a hung sample() does not block the tick');
  assert.deepEqual(fleet, { management: { error: 'failed to load: x' }, analytics: { n: 2 } });
  assert.throws(() => toJson({ s: 'x'.repeat(100) }, 50), /larger/);
});

test('fleet notify honours device categories and quiet hours, and is rate limited', async () => {
  const sent = [];
  const devices = [
    { subscription: { endpoint: 'a' }, categories: ['system'] },
    { subscription: { endpoint: 'b' }, categories: ['agent-input'] },
    { subscription: { endpoint: 'c' }, categories: ['system'], snoozes: { all: Date.now() + 60_000 } },
  ];
  const read = async (name) => (name === 'vapid.json' ? { publicKey: 'k' } : devices);
  const notifyFor = createFleetNotify({ read, send: async (sub, msg) => { sent.push([sub.endpoint, msg]); return { ok: true }; } });
  const notify = notifyFor('health');
  await assert.rejects(notify({}), /title/);
  const r = await notify({ title: 'Disk', body: 'Low', tag: 'disk', url: '//evil' });
  assert.deepEqual(r, { ok: true, sent: 1 });
  assert.equal(sent[0][0], 'a');
  assert.equal(sent[0][1].tag, 'fleet-health-disk');
  assert.ok(!('url' in sent[0][1]));
  await notify({ title: 'Input', category: 'agent-input', url: '/#agents' });
  assert.equal(sent[1][0], 'b');
  assert.equal(sent[1][1].url, '/#agents');
  for (let i = 0; i < 40; i++) await notify({ title: 'spam' });
  assert.equal((await notify({ title: 'spam' })).error, 'rate limited');
});

test('companions only send credentials over https (http only to localhost)', () => {
  assert.equal(checkHostUrl('https://monitor.example/path'), 'https://monitor.example');
  assert.equal(checkHostUrl('http://127.0.0.1:3780'), 'http://127.0.0.1:3780');
  assert.throws(() => checkHostUrl('http://192.168.1.4:3780'), /https/);
  assert.throws(() => checkHostUrl('https://u:p@monitor.example'), /credentials/);
  assert.deepEqual(parseAllowList('health, management,health'), ['health', 'management']);
  assert.throws(() => parseAllowList('rm -rf'));
});

test('hub close fails pending commands', async () => {
  const { hub } = hubAt(1);
  hub.report(ID, { pc: { hostname: 'x' }, commands: ['health'] });
  const p = hub.send('c-' + ID, 'health', {});
  await setImmediate();
  hub.close();
  await assert.rejects(p, /shutting down/);
});

test('companion retries through outages and reports at once after waking from sleep', { timeout: 10_000 }, async () => {
  const { runCompanion } = await import('../src/transport/companion.js');
  let up = false;
  let clock = Date.now();
  const bodies = [];
  const fetchImpl = async (url, init) => {
    if (!up) throw new TypeError('fetch failed'); // network gone (sleep, Wi-Fi change)
    bodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ ok: true, needExtensions: false }), { status: 200 });
  };
  const runner = await runCompanion({
    config: { host: 'https://monitor.example', token: 'apmc_x' },
    probe: async () => ({ hostname: 'lap' }),
    fleetDir: path.join(fixtures, 'does-not-exist'),
    fetchImpl, reportMs: 60_000, wakeCheckMs: 20, now: () => clock, log: () => {},
  });
  try {
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(bodies.length, 0);
    up = true;
    clock += 25_000; // timers stalled while asleep: a wall-clock jump
    for (let i = 0; i < 100 && !bodies.length; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(bodies.length, 1, 'woke and reported without waiting for backoff');
    assert.equal(bodies[0].pc.hostname, 'lap');
    assert.deepEqual(bodies[0].commands, [], 'no commands unless allowed');
    assert.deepEqual(bodies[0].extensions, {}, 'first report sends extensions');
    runner.reportNow();
    for (let i = 0; i < 100 && bodies.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(!('extensions' in bodies[1]), 'unchanged extensions are not re-uploaded');
  } finally {
    await runner.stop();
  }
});
