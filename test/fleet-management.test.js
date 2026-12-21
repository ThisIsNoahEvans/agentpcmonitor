import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { PREVIEW_TTL_MS, createManagement, readConfig } from '../src/fleet/management.js';
import { realpath, removeFile, scanFiles, statFile } from '../src/fleet/management-system.js';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), `apm-mgmt-${p}-`));
const T0 = 1_800_000_000_000;
const MAC = 'aa:bb:cc:dd:ee:ff';
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

function fakes(over = {}) {
  const calls = { restarts: [], signals: [], tasks: [], git: [], packets: [], removed: [] };
  let alive = true;
  const deps = {
    platform: 'linux',
    uid: 1000,
    selfPid: 50,
    parentPid: 40,
    home: '/home/u',
    pollMs: 1,
    killGraceMs: 20,
    listProcesses: async () => [
      { pid: 2000, uid: 1000, cpu: 190, rssKb: 1024, start: 'Mon Dec 21 01:00:00 2026', comm: 'hog' },
      { pid: 2100, uid: 0, cpu: 300, rssKb: 1024, start: 'Mon Dec 21 01:00:00 2026', comm: 'rootproc' },
      { pid: 2200, uid: 1000, cpu: 2, rssKb: 1024, start: 'Mon Dec 21 01:00:00 2026', comm: 'calm' },
      { pid: 50, uid: 1000, cpu: 99, rssKb: 1024, start: 'Mon Dec 21 01:00:00 2026', comm: 'node' },
    ],
    signal: (pid, sig) => {
      calls.signals.push([pid, sig]);
      if (sig === 'SIGTERM') alive = false;
    },
    isAlive: () => alive,
    restartService: async (n) => calls.restarts.push(n),
    runTask: async (cmd, args) => (calls.tasks.push([cmd, ...args]), 'done'),
    git: async (args) => {
      calls.git.push(args.join(' '));
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return `${calls.git.some((g) => g.startsWith('merge --ff-only')) ? SHA_B : SHA_A}\n`;
      if (args[0] === 'rev-parse') return `${SHA_B}\n`;
      if (args[0] === 'verify-commit' && over.unsigned) throw new Error('no signature');
      if (args[0] === 'merge-base' && over.diverged) throw new Error('not ancestor');
      if (args[0] === 'rev-list') return '3\n';
      if (args[0] === 'log') return 'Fix things\n';
      return '';
    },
    sendMagicPacket: async (mac, bc) => calls.packets.push([mac, bc]),
    scanFiles,
    statFile,
    realpath,
    removeFile: async (f) => (calls.removed.push(f), removeFile(f)),
    ...over,
  };
  return { deps, calls };
}

function fleet({ hostEnv = {}, compEnv = {}, compOver = {}, hostOver = {} } = {}) {
  const host = fakes(hostOver);
  const comp = fakes(compOver);
  const h = createManagement({ ...host.deps, dataDir: tmp('host'), env: { APM_MANAGEMENT_WOL: '1', ...hostEnv } });
  const compDir = tmp('comp');
  const c = createManagement({
    ...comp.deps,
    dataDir: compDir,
    env: {
      APM_MANAGEMENT: '1',
      APM_MANAGEMENT_SERVICES: 't3code.service,agentpcmonitor.service',
      APM_MANAGEMENT_TASKS: 'docker-builder-prune,journal-vacuum',
      APM_MANAGEMENT_UPDATE: '1',
      APM_MANAGEMENT_WOL_MAC: MAC,
      ...compEnv,
    },
  });
  const sent = [];
  const send = async (pcId, payload) => {
    sent.push([pcId, payload]);
    return pcId === 'pc-comp' ? c.execute({ payload, now: T0 }) : { ok: false, error: 'not paired' };
  };
  async function snapshot(status = 'online') {
    return {
      pcs: [
        { id: 'local', status: 'online', hostname: 'host', extensions: { management: await h.collect({ now: T0 }) } },
        { id: 'pc-comp', status, hostname: 'studio', extensions: { management: await c.collect({ now: T0 }) } },
        { id: 'peer-0', status: 'online', hostname: 'sshbox' },
      ],
    };
  }
  const act = async (body, extra = {}) => h.action({ body, role: 'admin', send, now: T0, snapshot: await snapshot(), ...extra });
  return { h, c, host, comp, send, sent, snapshot, act, compDir };
}

test('readConfig keeps only safe allowlist entries', () => {
  const c = readConfig({
    APM_MANAGEMENT: '1',
    APM_MANAGEMENT_SERVICES: 'ok.service,bad;rm -rf,also ok',
    APM_MANAGEMENT_CLEANUP: 'root=/,home=~,above=/home,npm=~/.npm/_cacache:3,tmp=/var/tmp/builds',
    APM_MANAGEMENT_TASKS: 'docker-builder-prune,sh -c evil',
    APM_MANAGEMENT_WOL_MAC: 'not-a-mac',
  }, '/home/u');
  assert.deepEqual(c.services, ['ok.service']);
  assert.deepEqual(Object.keys(c.cleanup), ['npm', 'tmp']);
  assert.deepEqual(c.cleanup.npm, { root: '/home/u/.npm/_cacache', days: 3 });
  assert.deepEqual(c.tasks, ['docker-builder-prune']);
  assert.equal(c.wakeSelf, null);
  assert.equal(readConfig({}, '/home/u').enabled, false);
});

test('collect advertises per-OS support and marks unavailable operations explicitly', async () => {
  const { deps } = fakes({ platform: 'win32', listProcesses: async () => null });
  const m = createManagement({ ...deps, env: { APM_MANAGEMENT: '1', APM_MANAGEMENT_SERVICES: 'x.service', APM_MANAGEMENT_TASKS: 'journal-vacuum' } });
  const out = await m.collect({ now: T0 });
  assert.equal(out.ops['service-restart'].supported, false);
  assert.match(out.ops['service-restart'].reason, /win32/);
  assert.match(out.ops['process-stop'].reason, /win32/);
  assert.equal(out.ops.maintenance.supported, false);
  assert.equal(out.ops['storage-cleanup'].reason, 'No cleanup roots allowlisted');
  const off = await createManagement({ ...deps, env: {} }).collect({ now: T0 });
  assert.deepEqual([off.enabled, off.ops], [false, undefined]);
});

test('collect lists only runaway processes owned by the monitor user, cached outside the hot poll', async () => {
  let n = 0;
  const { deps } = fakes();
  const list = deps.listProcesses;
  const m = createManagement({ ...deps, listProcesses: async () => (n++, list()), env: { APM_MANAGEMENT: '1' } });
  const a = await m.collect({ now: T0 });
  await m.collect({ now: T0 + 1000 });
  assert.equal(n, 1);
  assert.deepEqual(a.ops['process-stop'].targets.map((p) => p.pid), [2000]);
});

test('viewers, "all" scope and unknown machines are refused before anything is sent', async () => {
  const f = fleet();
  const snap = await f.snapshot();
  const viewer = await f.h.action({ body: { op: 'preview', pcId: 'pc-comp', kind: 'service-restart', target: 't3code.service' }, role: 'viewer', send: f.send, now: T0, snapshot: snap });
  assert.equal(viewer.ok, false);
  assert.equal(viewer.status, 403);
  assert.equal((await f.h.action({ body: { op: 'audit' }, role: 'viewer', snapshot: snap })).ok, false);
  for (const pcId of ['all', '', undefined, ['pc-comp'], 'ghost']) {
    const r = await f.act({ op: 'preview', pcId, kind: 'service-restart', target: 't3code.service' });
    assert.equal(r.error, 'Choose one specific machine');
  }
  assert.equal((await f.act({ op: 'preview', pcId: 'pc-comp', kind: 'shell', target: 'ls' })).error, 'Unknown operation');
  assert.equal(f.sent.length, 0);
});

test('SSH-only peers and disabled companions are unavailable', async () => {
  const f = fleet();
  const r = await f.act({ op: 'preview', pcId: 'peer-0', kind: 'service-restart', target: 't3code.service' });
  assert.equal(r.error, 'Not a paired companion');
  const g = fleet({ compEnv: { APM_MANAGEMENT: '0' } });
  assert.equal((await g.act({ op: 'preview', pcId: 'pc-comp', kind: 'service-restart', target: 't3code.service' })).error, 'Disabled on this machine');
  const sampled = await f.h.sample({ snapshot: await f.snapshot(), now: T0 });
  assert.equal(sampled.machines['peer-0'].available, false);
  assert.equal(sampled.machines['pc-comp'].available, true);
  assert.equal(sampled.machines.local.reason, 'Disabled on this machine');
  assert.equal(f.sent.length + g.sent.length, 0);
});

test('service restart: preview, typed confirmation, single use, then audit on both ends', async () => {
  const f = fleet();
  const p = await f.act({ op: 'preview', pcId: 'pc-comp', kind: 'service-restart', target: 't3code.service' });
  assert.equal(p.ok, true);
  assert.equal(p.confirmPhrase, 'studio');
  assert.equal(f.comp.calls.restarts.length, 0);

  const wrong = await f.act({ op: 'confirm', previewId: p.previewId, pcId: 'pc-comp', confirmText: 'host' });
  assert.equal(wrong.error, 'Type the machine name to confirm');
  // The preview was consumed by the failed attempt.
  assert.equal((await f.act({ op: 'confirm', previewId: p.previewId, pcId: 'pc-comp', confirmText: 'studio' })).error, 'Preview expired or already used');

  const p2 = await f.act({ op: 'preview', pcId: 'pc-comp', kind: 'service-restart', target: 't3code.service' });
  const other = await f.act({ op: 'confirm', previewId: p2.previewId, pcId: 'local', confirmText: 'studio' });
  assert.equal(other.error, 'Machine does not match the preview');

  const p3 = await f.act({ op: 'preview', pcId: 'pc-comp', kind: 'service-restart', target: 't3code.service' });
  const ok = await f.act({ op: 'confirm', previewId: p3.previewId, pcId: 'pc-comp', confirmText: ' studio ' });
  assert.equal(ok.ok, true);
  assert.equal(ok.outcome, 'restarted');
  assert.deepEqual(f.comp.calls.restarts, ['t3code.service']);
  const replay = await f.act({ op: 'confirm', previewId: p3.previewId, pcId: 'pc-comp', confirmText: 'studio' });
  assert.equal(replay.ok, false);
  assert.deepEqual(f.comp.calls.restarts, ['t3code.service']);

  const audit = await f.act({ op: 'audit' });
  assert.ok(audit.entries.some((e) => e.side === 'host' && e.result === 'ok' && e.kind === 'service-restart' && e.hostname === 'studio'));
  assert.ok(audit.entries.some((e) => e.result === 'refused' && e.reason === 'Type the machine name to confirm'));
  const compLog = fs.readFileSync(path.join(f.compDir, 'management-audit.log'), 'utf8');
  assert.match(compLog, /"phase":"run".*"result":"ok"/);
});

test('companion refuses non-allowlisted services even if asked directly', async () => {
  const f = fleet();
  const r = await f.act({ op: 'preview', pcId: 'pc-comp', kind: 'service-restart', target: 'sshd.service' });
  assert.equal(r.error, 'Service is not allowlisted');
  const direct = await f.c.execute({ payload: { v: 1, phase: 'preview', kind: 'service-restart', target: '; reboot', nonce: 'c'.repeat(32), expiresAt: T0 + 1000 }, now: T0 });
  assert.equal(direct.ok, false);
  assert.deepEqual(f.comp.calls.restarts, []);
});

test('companion replay protection: nonce reuse, token reuse, expiry and tampering', async () => {
  const f = fleet();
  const n = () => Math.random().toString(16).slice(2).padEnd(32, '0').slice(0, 32);
  const base = { v: 1, kind: 'maintenance', target: 'docker-builder-prune', expiresAt: T0 + 30_000 };
  const pre = await f.c.execute({ payload: { ...base, phase: 'preview', nonce: 'd'.repeat(32) }, now: T0 });
  assert.equal(pre.ok, true);
  assert.equal((await f.c.execute({ payload: { ...base, phase: 'preview', nonce: 'd'.repeat(32) }, now: T0 })).error, 'Replay refused');
  assert.equal((await f.c.execute({ payload: { ...base, phase: 'preview', nonce: n(), expiresAt: T0 - 1 }, now: T0 })).error, 'Request expired');
  assert.equal((await f.c.execute({ payload: { ...base, phase: 'preview', nonce: n(), expiresAt: T0 + 3_600_000 }, now: T0 })).error, 'Request expired');

  const tampered = await f.c.execute({ payload: { ...base, phase: 'run', target: 'npm-cache-verify', token: pre.token, digest: pre.digest, nonce: n() }, now: T0 });
  assert.equal(tampered.error, 'Request does not match the preview');
  // Token was consumed by the tampered attempt.
  const again = await f.c.execute({ payload: { ...base, phase: 'run', token: pre.token, digest: pre.digest, nonce: n() }, now: T0 });
  assert.equal(again.error, 'Preview expired or already used');

  const pre2 = await f.c.execute({ payload: { ...base, phase: 'preview', nonce: n() }, now: T0 });
  const late = await f.c.execute({ payload: { ...base, phase: 'run', token: pre2.token, digest: pre2.digest, nonce: n(), expiresAt: T0 + PREVIEW_TTL_MS + 20_000 }, now: T0 + PREVIEW_TTL_MS + 1 });
  assert.equal(late.ok, false);

  const pre3 = await f.c.execute({ payload: { ...base, phase: 'preview', nonce: n() }, now: T0 });
  const run = await f.c.execute({ payload: { ...base, phase: 'run', token: pre3.token, digest: pre3.digest, nonce: n() }, now: T0 });
  assert.equal(run.ok, true);
  assert.deepEqual(f.comp.calls.tasks, [['docker', 'builder', 'prune', '--force']]);
});

test('host previews expire', async () => {
  const f = fleet();
  const p = await f.act({ op: 'preview', pcId: 'pc-comp', kind: 'maintenance', target: 'docker-builder-prune' });
  const r = await f.h.action({ body: { op: 'confirm', previewId: p.previewId, pcId: 'pc-comp', confirmText: 'studio' }, role: 'admin', send: f.send, now: T0 + PREVIEW_TTL_MS + 1, snapshot: await f.snapshot() });
  assert.equal(r.ok, false);
  assert.deepEqual(f.comp.calls.tasks, []);
});

test('process stop only targets the previewed runaway and escalates to SIGKILL', async () => {
  const f = fleet();
  const start = 'Mon Dec 21 01:00:00 2026';
  for (const pid of [2100, 2200, 50]) {
    const r = await f.act({ op: 'preview', pcId: 'pc-comp', kind: 'process-stop', target: { pid, start } });
    assert.equal(r.ok, false, `pid ${pid} must be refused`);
  }
  assert.equal((await f.act({ op: 'preview', pcId: 'pc-comp', kind: 'process-stop', target: { pid: 2000, start: 'other' } })).ok, false);
  const p = await f.act({ op: 'preview', pcId: 'pc-comp', kind: 'process-stop', target: { pid: 2000, start } });
  assert.equal(p.plan.comm, 'hog');
  const ok = await f.act({ op: 'confirm', previewId: p.previewId, pcId: 'pc-comp', confirmText: 'studio' });
  assert.equal(ok.outcome, 'terminated');
  assert.deepEqual(f.comp.calls.signals, [[2000, 'SIGTERM']]);

  const g = fleet({ compOver: { signal: (pid, sig) => g.comp.calls.signals.push([pid, sig]), isAlive: () => true } });
  const q = await g.act({ op: 'preview', pcId: 'pc-comp', kind: 'process-stop', target: { pid: 2000, start } });
  // Not dependent on real time: escalation happens once the grace period passes.
  const ok2 = await g.act({ op: 'confirm', previewId: q.previewId, pcId: 'pc-comp', confirmText: 'studio' });
  assert.equal(ok2.outcome, 'killed');
  assert.deepEqual(g.comp.calls.signals.map((s) => s[1]), ['SIGTERM', 'SIGKILL']);
});

test('process stop refuses when the PID was reused after the preview', async () => {
  let swapped = false;
  const f = fleet({
    compOver: {
      listProcesses: async () => [{ pid: 2000, uid: 1000, cpu: 190, rssKb: 1, start: swapped ? 'Tue' : 'Mon', comm: 'hog' }],
    },
  });
  const p = await f.act({ op: 'preview', pcId: 'pc-comp', kind: 'process-stop', target: { pid: 2000, start: 'Mon' } });
  swapped = true;
  const r = await f.act({ op: 'confirm', previewId: p.previewId, pcId: 'pc-comp', confirmText: 'studio' });
  assert.equal(r.error, 'Process changed since preview');
  assert.deepEqual(f.comp.calls.signals, []);
});

test('storage cleanup deletes only previewed files that are unchanged, never following symlinks', async () => {
  const root = tmp('clean');
  const outside = tmp('outside');
  const old = (T0 - 10 * 86_400_000) / 1000;
  const mk = (rel, t = old) => {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, 'x'.repeat(100));
    fs.utimesSync(full, t, t);
  };
  mk('a.bin');
  mk('sub/b.bin');
  mk('changed.bin');
  mk('fresh.bin', T0 / 1000);
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep');
  fs.utimesSync(path.join(outside, 'keep.txt'), old, old);
  fs.symlinkSync(outside, path.join(root, 'link'));

  const f = fleet({ compEnv: { APM_MANAGEMENT_CLEANUP: `cache=${root}:7` } });
  const p = await f.act({ op: 'preview', pcId: 'pc-comp', kind: 'storage-cleanup', target: 'cache' });
  assert.equal(p.ok, true);
  assert.equal(p.plan.count, 3);
  assert.equal(p.plan.bytes, 300);
  assert.equal(p.plan.files, undefined, 'full file list stays on the machine');
  fs.writeFileSync(path.join(root, 'changed.bin'), 'different size');
  mk('later.bin');
  const r = await f.act({ op: 'confirm', previewId: p.previewId, pcId: 'pc-comp', confirmText: 'studio' });
  assert.deepEqual([r.removed, r.skipped, r.freed], [2, 1, 200]);
  assert.ok(fs.existsSync(path.join(root, 'changed.bin')));
  assert.ok(fs.existsSync(path.join(root, 'fresh.bin')));
  assert.ok(fs.existsSync(path.join(root, 'later.bin')));
  assert.ok(fs.existsSync(path.join(outside, 'keep.txt')));
  assert.equal((await f.act({ op: 'preview', pcId: 'pc-comp', kind: 'storage-cleanup', target: '../etc' })).error, 'Cleanup root is not allowlisted');
});

test('monitor update requires a signed fast-forward and lands exactly on the previewed commit', async () => {
  const bad = fleet({ compOver: { unsigned: true } });
  assert.equal((await bad.act({ op: 'preview', pcId: 'pc-comp', kind: 'monitor-update' })).error, 'Target commit signature did not verify');
  const div = fleet({ compOver: { diverged: true } });
  assert.equal((await div.act({ op: 'preview', pcId: 'pc-comp', kind: 'monitor-update' })).error, 'Update is not a fast-forward');
  const off = fleet({ compEnv: { APM_MANAGEMENT_UPDATE: '0' } });
  assert.equal((await off.act({ op: 'preview', pcId: 'pc-comp', kind: 'monitor-update' })).error, 'Updates not enabled');

  const f = fleet();
  const p = await f.act({ op: 'preview', pcId: 'pc-comp', kind: 'monitor-update' });
  assert.deepEqual([p.plan.current, p.plan.target, p.plan.commits, p.plan.verified], [SHA_A, SHA_B, 3, true]);
  const r = await f.act({ op: 'confirm', previewId: p.previewId, pcId: 'pc-comp', confirmText: 'studio' });
  assert.equal(r.outcome, 'updated');
  assert.ok(f.comp.calls.git.includes(`merge --ff-only --quiet ${SHA_B}`));
});

test('maintenance runs only predefined tasks supported on the OS', async () => {
  const f = fleet({ compOver: { platform: 'darwin' } });
  const snap = await f.snapshot();
  assert.deepEqual(snap.pcs[1].extensions.management.ops.maintenance.targets.map((t) => t.id), ['docker-builder-prune']);
  assert.equal((await f.act({ op: 'preview', pcId: 'pc-comp', kind: 'maintenance', target: 'journal-vacuum' })).error, 'Task is not allowlisted');
  assert.equal((await f.act({ op: 'preview', pcId: 'pc-comp', kind: 'maintenance', target: 'npm-cache-verify' })).error, 'Task is not allowlisted');
  assert.deepEqual(f.comp.calls.tasks, []);
});

test('Wake-on-LAN uses the address learned while online, only for an offline machine', async () => {
  const f = fleet();
  const online = await f.snapshot('online');
  const early = await f.h.action({ body: { op: 'preview', pcId: 'pc-comp', kind: 'wake' }, role: 'admin', now: T0, snapshot: await f.snapshot('offline') });
  assert.equal(early.error, 'No Wake-on-LAN address known for this machine');
  await f.h.sample({ snapshot: online, now: T0 });
  assert.equal((await f.act({ op: 'preview', pcId: 'pc-comp', kind: 'wake' })).error, 'Machine is already online');
  const offline = await f.snapshot('offline');
  const sampled = await f.h.sample({ snapshot: offline, now: T0 });
  assert.equal(sampled.machines['pc-comp'].wake, true);
  const p = await f.h.action({ body: { op: 'preview', pcId: 'pc-comp', kind: 'wake' }, role: 'admin', send: f.send, now: T0, snapshot: offline });
  assert.equal(p.plan.mac, MAC);
  const r = await f.h.action({ body: { op: 'confirm', previewId: p.previewId, pcId: 'pc-comp', confirmText: 'studio' }, role: 'admin', send: f.send, now: T0, snapshot: offline });
  assert.equal(r.outcome, 'packet-sent');
  assert.deepEqual(f.host.calls.packets, [[MAC, '255.255.255.255']]);
  assert.equal(f.sent.length, 0, 'wake never contacts the target');

  const noWol = fleet({ hostEnv: { APM_MANAGEMENT_WOL: '0' } });
  await noWol.h.sample({ snapshot: online, now: T0 });
  const res = await noWol.h.action({ body: { op: 'preview', pcId: 'pc-comp', kind: 'wake' }, role: 'admin', now: T0, snapshot: offline });
  assert.equal(res.error, 'Wake-on-LAN is not enabled on the host');
});

test('offline companions refuse non-wake operations', async () => {
  const f = fleet();
  const r = await f.h.action({ body: { op: 'preview', pcId: 'pc-comp', kind: 'maintenance', target: 'docker-builder-prune' }, role: 'admin', send: f.send, now: T0, snapshot: await f.snapshot('stale') });
  assert.equal(r.error, 'Machine is stale');
  assert.equal(f.sent.length, 0);
});

test('host can manage itself in-process when opted in', async () => {
  const f = fleet({ hostEnv: { APM_MANAGEMENT: '1', APM_MANAGEMENT_TASKS: 'npm-cache-verify' } });
  const p = await f.act({ op: 'preview', pcId: 'local', kind: 'maintenance', target: 'npm-cache-verify' });
  const r = await f.act({ op: 'confirm', previewId: p.previewId, pcId: 'local', confirmText: 'host' });
  assert.equal(r.ok, true);
  assert.deepEqual(f.host.calls.tasks, [['npm', 'cache', 'verify']]);
  assert.equal(f.sent.length, 0);
});
