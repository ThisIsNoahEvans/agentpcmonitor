import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';
import { createEngine } from '../src/notify/engine.js';
import { encryptPayload, isPushEndpoint, isValidSubscription } from '../src/notify/webpush.js';

const T0 = Date.parse('2026-01-01T12:00:00Z');

function snapshot(overrides = {}) {
  return {
    system: { cpu: { usagePct: 10, loadAvg: [1, 1, 1] }, memory: { usedPct: 30, swapPct: 0, available: 2e10 } },
    hardware: { gpu: { available: false }, sensors: [] },
    t3: { service: { active: true, state: 'active' } },
    storage: { filesystems: [] },
    limits: { accounts: [] },
    runners: { runners: [] },
    docker: { available: true, problems: [] },
    ...overrides,
  };
}
const memory = (usedPct) => snapshot({ system: { cpu: { usagePct: 10, loadAvg: [1, 1, 1] }, memory: { usedPct, swapPct: 0, available: 1e9 } } });
const titles = (alerts) => alerts.map((a) => a.title);
const at = (seconds) => ({ now: T0 + seconds * 1000 });

test('a condition fires once after holding, and again only after clearing', () => {
  const engine = createEngine(null, { now: T0 });
  assert.deepEqual(engine.evaluate(memory(95), [], at(0)), []);
  assert.deepEqual(engine.evaluate(memory(95), [], at(119)), []);
  assert.deepEqual(titles(engine.evaluate(memory(95), [], at(120))), ['Memory nearly full']);
  assert.deepEqual(engine.evaluate(memory(95), [], at(500)), []);
  // Between the two thresholds is still the same episode.
  engine.evaluate(memory(88), [], at(501));
  assert.deepEqual(engine.evaluate(memory(95), [], at(700)), []);
  engine.evaluate(memory(50), [], at(701));
  engine.evaluate(memory(95), [], at(702));
  assert.equal(engine.evaluate(memory(95), [], at(900)).length, 1);
});

test('a brief spike does not fire', () => {
  const engine = createEngine(null, { now: T0 });
  engine.evaluate(memory(95), [], at(0));
  engine.evaluate(memory(50), [], at(60));
  engine.evaluate(memory(95), [], at(100));
  assert.deepEqual(engine.evaluate(memory(95), [], at(150)), []);
});

test('active conditions survive a restart without repeating', () => {
  const first = createEngine(null, { now: T0 });
  first.evaluate(memory(95), [], at(0));
  first.evaluate(memory(95), [], at(120));
  const second = createEngine(JSON.parse(JSON.stringify(first.state)), at(130));
  second.evaluate(memory(95), [], at(130));
  assert.deepEqual(second.evaluate(memory(95), [], at(400)), []);
});

test('AI limit: near, reached, then available again', () => {
  const engine = createEngine(null, { now: T0 });
  const limits = (used) => snapshot({ limits: { accounts: [{ id: 'c1', label: 'Claude 1', updatedAt: T0, sessionUsedPct: used, weeklyUsedPct: 10, limitReached: used === 100 }] } });
  assert.deepEqual(titles(engine.evaluate(limits(92), [], at(0))), ['Claude 1 at 92%']);
  assert.deepEqual(titles(engine.evaluate(limits(100), [], at(10))), ['Claude 1 hit its limit']);
  assert.deepEqual(titles(engine.evaluate(limits(2), [], at(20))), ['Claude 1 is available again']);
});

test('failed CI jobs notify once, and not for jobs from before the monitor knew', () => {
  const engine = createEngine(null, { now: T0 });
  const runner = (finishedAt) => snapshot({ runners: { runners: [{ name: 'r1', repo: 'org', service: { active: true, nRestarts: 0 }, lastJob: { name: 'build', result: 'Failed', finishedAt } }] } });
  assert.deepEqual(engine.evaluate(runner('2025-12-31T00:00:00Z'), [], at(0)), []);
  assert.deepEqual(titles(engine.evaluate(runner('2026-01-01T12:00:05Z'), [], at(10))), ['CI job failed: build']);
  assert.deepEqual(engine.evaluate(runner('2026-01-01T12:00:05Z'), [], at(12)), []);
});

test('a pending agent request notifies even if it predates the monitor', () => {
  const engine = createEngine(null, { now: T0 });
  const request = { id: 'request:1', at: '2025-12-31T00:00:00Z', pending: true, category: 'agent-input', title: 'Agent needs approval', body: 'x' };
  assert.equal(engine.evaluate(snapshot(), [request], at(0)).length, 1);
  assert.equal(engine.evaluate(snapshot(), [request], at(10)).length, 0);
});

test('reboot is reported only when the boot id changes', () => {
  const engine = createEngine(null, { now: T0 });
  assert.deepEqual(engine.evaluate(snapshot(), [], { ...at(0), bootId: 'a' }), []);
  assert.deepEqual(titles(engine.evaluate(snapshot(), [], { ...at(1), bootId: 'b' })), ['PC restarted']);
});

test('only real push services are accepted', () => {
  assert.ok(isPushEndpoint('https://web.push.apple.com/QAbc'));
  assert.ok(!isPushEndpoint('http://web.push.apple.com/QAbc'));
  assert.ok(!isPushEndpoint('https://127.0.0.1/'));
  assert.ok(!isPushEndpoint('https://web.push.apple.com.example.net/'));
  assert.ok(!isValidSubscription({ endpoint: 'https://web.push.apple.com/x', keys: { p256dh: 'AA', auth: 'AA' } }));
});

test('payloads decrypt with the subscriber keys (RFC 8291)', () => {
  const ua = crypto.createECDH('prime256v1');
  const uaPublic = ua.generateKeys();
  const auth = crypto.randomBytes(16);
  const body = encryptPayload({ keys: { p256dh: uaPublic.toString('base64url'), auth: auth.toString('base64url') } }, 'hello');

  const salt = body.subarray(0, 16);
  const idLength = body[20];
  const asPublic = body.subarray(21, 21 + idLength);
  const data = body.subarray(21 + idLength);
  const hkdf = (ikm, s, info, len) => Buffer.from(crypto.hkdfSync('sha256', ikm, s, info, len));
  const ikm = hkdf(ua.computeSecret(asPublic), auth, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32);
  const decipher = crypto.createDecipheriv('aes-128-gcm', hkdf(ikm, salt, 'Content-Encoding: aes128gcm\0', 16), hkdf(ikm, salt, 'Content-Encoding: nonce\0', 12));
  decipher.setAuthTag(data.subarray(-16));
  const plain = Buffer.concat([decipher.update(data.subarray(0, -16)), decipher.final()]);
  assert.equal(plain.subarray(0, -1).toString(), 'hello');
  assert.equal(plain.at(-1), 2);
});

test('AI limit notifications use the provider window labels', async () => {
  const { evaluateConditions } = await import('../src/notify/rules.js');
  const s = snapshot({ limits: { accounts: [{ id: 'cursor', label: 'Grok Build', updatedAt: T0, sessionUsedPct: 92, sessionLabel: 'Cursor Models', weeklyUsedPct: 10, weeklyLabel: 'Overall' }] } });
  const near = evaluateConditions(s).find((c) => c.key === 'limit-near:cursor:session');
  assert.match(near.body, /^Cursor Models limit nearly used up/);
});

test('a runner on standby raises nothing, a runner that is down does', () => {
  const runner = (state, service) => snapshot({ runners: { runners: [{ name: 'r1', state, service: { active: false, nRestarts: 0, ...service } }] } });
  const engine = createEngine(null, { now: T0 });
  const standby = runner('standby', { activeState: 'inactive', subState: 'dead' });
  assert.deepEqual(engine.evaluate(standby, [], at(0)), []);
  assert.deepEqual(engine.evaluate(standby, [], at(600)), []);
  const down = runner('down', { activeState: 'failed', subState: 'failed' });
  engine.evaluate(down, [], at(610));
  assert.deepEqual(titles(engine.evaluate(down, [], at(680))), ['Runner r1 is down']);
});
