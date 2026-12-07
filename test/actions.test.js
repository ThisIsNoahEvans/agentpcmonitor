import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createActions, isLoopbackHost, resolveActionsConfig } from '../src/actions/index.js';

function make(overrides = {}) {
  const calls = { signals: [], restarts: [], cleanups: [], prunes: 0 };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-actions-'));
  let alive = true;
  const deps = {
    env: { APM_ENABLE_ACTIONS: '1' },
    host: '127.0.0.1',
    dataDir,
    uid: 1000,
    selfPid: 500,
    parentPid: 400,
    pollMs: 1,
    listProcesses: () => [{ pid: 2000, comm: 'hog' }, { pid: 1, comm: 'systemd' }, { pid: 500, comm: 'node' }, { pid: 900, comm: 't3' }, { pid: 3000, comm: 'rootproc' }],
    protectedPids: async () => [900],
    procInfo: (pid) => (pid === 3000 ? { uid: 0, comm: 'rootproc' } : pid === 2000 ? { uid: 1000, comm: 'hog' } : pid === 900 ? { uid: 1000, comm: 't3' } : null),
    signal: (pid, sig) => {
      calls.signals.push([pid, sig]);
      if (sig === 'SIGTERM' && deps.dies) alive = false;
      if (sig === 'SIGKILL') alive = false;
    },
    isAlive: () => alive,
    listRunnerUnits: async () => ['gh-runner@one.service'],
    restartUnit: async (u) => calls.restarts.push(u),
    runCleanup: async (dry) => (calls.cleanups.push(dry), { dry }),
    pruneDocker: async () => (calls.prunes++, 'ok'),
    dies: true,
    ...overrides,
  };
  const a = createActions(deps);
  const req = (extra = {}) => ({
    headers: {
      host: '127.0.0.1:3780',
      origin: 'http://127.0.0.1:3780',
      'content-type': 'application/json',
      'x-apm-action-token': a.token,
      ...extra,
    },
    remoteAddress: '127.0.0.1',
  });
  const audit = () => {
    try {
      return fs.readFileSync(path.join(dataDir, 'actions-audit.log'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  };
  return { a, calls, req, audit, deps };
}

test('loopback detection and config gating', () => {
  assert.ok(isLoopbackHost('127.0.0.1') && isLoopbackHost('::1') && isLoopbackHost('localhost'));
  assert.ok(!isLoopbackHost('0.0.0.0') && !isLoopbackHost('192.168.1.5'));
  assert.equal(resolveActionsConfig({}, '127.0.0.1').enabled, false);
  assert.equal(resolveActionsConfig({ APM_ENABLE_ACTIONS: 'true' }, '127.0.0.1').enabled, false);
  assert.equal(resolveActionsConfig({ APM_ENABLE_ACTIONS: '1' }, '127.0.0.1').enabled, true);
  assert.equal(resolveActionsConfig({ APM_ENABLE_ACTIONS: '1' }, '0.0.0.0').enabled, false);
  assert.equal(resolveActionsConfig({ APM_ENABLE_ACTIONS: '1', APM_ACTIONS_ALLOW_REMOTE: '1' }, '0.0.0.0').enabled, true);
});

test('disabled by default: refuses everything, exposes no token, does nothing', async () => {
  const t = make({ env: {} });
  assert.equal(t.a.describe({ headers: { host: '127.0.0.1' } }).token, null);
  const [status] = await t.a.handle('kill-process', { pid: 2000, comm: 'hog' }, t.req());
  assert.equal(status, 404);
  assert.deepEqual(t.calls.signals, []);
});

test('non-loopback host without opt-in is disabled', async () => {
  const t = make({ host: '0.0.0.0' });
  assert.equal(t.a.enabled, false);
  assert.equal(t.a.describe({ headers: { host: 'x' } }).token, null);
  const [status] = await t.a.handle('run-cleanup', { dry: true }, t.req());
  assert.equal(status, 404);
  assert.deepEqual(t.calls.cleanups, []);
});

test('loopback mode rejects non-loopback Host header (DNS rebinding)', async () => {
  const t = make();
  assert.equal(t.a.describe({ headers: { host: 'evil.example:3780' } }).token, null);
  const [status] = await t.a.handle('prune-docker-cache', { dry: false }, t.req({ host: 'evil.example:3780', origin: 'http://evil.example:3780' }));
  assert.equal(status, 403);
  assert.equal(t.calls.prunes, 0);
});

test('CSRF: cross-origin, missing origin, bad token, wrong content type all refused', async () => {
  const t = make();
  const body = { pid: 2000, comm: 'hog' };
  assert.equal((await t.a.handle('kill-process', body, t.req({ origin: 'http://evil.example' })))[0], 403);
  const noOrigin = t.req();
  delete noOrigin.headers.origin;
  assert.equal((await t.a.handle('kill-process', body, noOrigin))[0], 403);
  assert.equal((await t.a.handle('kill-process', body, t.req({ 'x-apm-action-token': 'nope' })))[0], 403);
  const noTok = t.req();
  delete noTok.headers['x-apm-action-token'];
  assert.equal((await t.a.handle('kill-process', body, noTok))[0], 403);
  assert.equal((await t.a.handle('kill-process', body, t.req({ 'content-type': 'text/plain' })))[0], 415);
  assert.deepEqual(t.calls.signals, []);
  assert.ok(t.audit().every((e) => e.result === 'refused'));
});

test('kill refuses PID 1, invalid PIDs, self, parent, protected, unlisted, other-user', async () => {
  const t = make();
  const tryKill = async (b) => (await t.a.handle('kill-process', b, t.req()))[0];
  assert.equal(await tryKill({ pid: 1, comm: 'systemd' }), 400);
  assert.equal(await tryKill({ pid: 0 }), 400);
  assert.equal(await tryKill({ pid: -5 }), 400);
  assert.equal(await tryKill({ pid: '2000', comm: 'hog' }), 400);
  assert.equal(await tryKill({ pid: 500, comm: 'node' }), 403);
  assert.equal(await tryKill({ pid: 400, comm: 'x' }), 403);
  assert.equal(await tryKill({ pid: 900, comm: 't3' }), 403);
  assert.equal(await tryKill({ pid: 4242, comm: 'x' }), 403);
  assert.equal(await tryKill({ pid: 3000, comm: 'rootproc' }), 403);
  assert.equal(await tryKill({ pid: 2000, comm: 'other' }), 409);
  assert.equal(await tryKill({ pid: 2000 }), 409);
  assert.deepEqual(t.calls.signals, []);
});

test('kill: dry run does not signal; real kill sends SIGTERM only if it exits', async () => {
  const t = make();
  const [s1, b1] = await t.a.handle('kill-process', { pid: 2000, comm: 'hog', dry: true }, t.req());
  assert.equal(s1, 200);
  assert.equal(b1.dryRun, true);
  assert.deepEqual(t.calls.signals, []);
  const [s2, b2] = await t.a.handle('kill-process', { pid: 2000, comm: 'hog' }, t.req());
  assert.equal(s2, 200);
  assert.equal(b2.outcome, 'terminated');
  assert.deepEqual(t.calls.signals, [[2000, 'SIGTERM']]);
});

test('kill escalates to SIGKILL when SIGTERM is ignored', async () => {
  let clock = 0;
  const t = make({ dies: false, now: () => (clock += 2000) });
  const [s, b] = await t.a.handle('kill-process', { pid: 2000, comm: 'hog' }, t.req());
  assert.equal(s, 200);
  assert.equal(b.outcome, 'killed');
  assert.deepEqual(t.calls.signals, [[2000, 'SIGTERM'], [2000, 'SIGKILL']]);
});

test('runner restart only for discovered runner units', async () => {
  const t = make();
  const go = async (b) => (await t.a.handle('restart-runner', b, t.req()))[0];
  assert.equal(await go({ unit: 't3code.service' }), 403);
  assert.equal(await go({ unit: 'gh-runner@one.service; rm -rf /' }), 400);
  assert.equal(await go({ unit: 42 }), 400);
  assert.equal(await go({}), 400);
  assert.equal(await go({ unit: 'gh-runner@one.service', dry: true }), 200);
  assert.deepEqual(t.calls.restarts, []);
  assert.equal(await go({ unit: 'gh-runner@one.service' }), 200);
  assert.deepEqual(t.calls.restarts, ['gh-runner@one.service']);
});

test('real cleanup requires a recent dry-run preview', async () => {
  let clock = 1_000_000;
  const t = make({ now: () => clock });
  const go = async (b) => (await t.a.handle('run-cleanup', b, t.req()))[0];
  assert.equal(await go({}), 409);
  assert.deepEqual(t.calls.cleanups, []);
  assert.equal(await go({ dry: true }), 200);
  assert.equal(await go({}), 200);
  assert.deepEqual(t.calls.cleanups, [true, false]);
  clock += 11 * 60_000;
  assert.equal(await go({}), 409);
});

test('docker prune: dry runs nothing, real runs once; unknown action refused', async () => {
  const t = make();
  assert.equal((await t.a.handle('prune-docker-cache', { dry: true }, t.req()))[0], 200);
  assert.equal(t.calls.prunes, 0);
  assert.equal((await t.a.handle('prune-docker-cache', {}, t.req()))[0], 200);
  assert.equal(t.calls.prunes, 1);
  assert.equal((await t.a.handle('rm-rf', {}, t.req()))[0], 404);
  assert.equal((await t.a.handle('interrupt-thread', {}, t.req()))[0], 404);
});

test('audit log records outcomes without command lines, env or tokens', async () => {
  const t = make();
  await t.a.handle('kill-process', { pid: 1, comm: 'systemd' }, t.req());
  await t.a.handle('kill-process', { pid: 2000, comm: 'hog' }, t.req());
  const log = t.audit();
  assert.equal(log.length, 2);
  assert.equal(log[0].result, 'refused');
  assert.equal(log[1].result, 'ok');
  assert.equal(log[1].client, 'loopback');
  assert.match(log[1].ts, /^\d{4}-/);
  const raw = JSON.stringify(log);
  assert.ok(!raw.includes(t.a.token));
});
