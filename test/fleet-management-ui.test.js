import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planSummary, render, targetValue, view } from '../src/public/fleet-management.js';

const mgmt = {
  enabled: true,
  platform: 'linux',
  ops: {
    'service-restart': { supported: true, targets: ['t3code.service'] },
    'process-stop': { supported: true, targets: [{ pid: 7, comm: '<hog>', cpu: 190, rssMb: 50, start: 'Mon' }], thresholds: { cpu: 80, rssMb: 4096 } },
    'storage-cleanup': { supported: false, reason: 'No cleanup roots allowlisted' },
    'monitor-update': { supported: true, ref: 'origin/main' },
    maintenance: { supported: false, reason: 'No tasks allowlisted for this OS' },
  },
};
const pcs = [
  { id: 'local', hostname: 'host', status: 'online' },
  { id: 'pc-1', hostname: 'studio', status: 'online', extensions: { management: mgmt } },
  { id: 'pc-2', hostname: 'laptop', status: 'offline' },
];
const snapshot = {
  pcs,
  fleet: { management: { machines: {
    local: { id: 'local', available: false, reason: 'Disabled on this machine' },
    'pc-1': { id: 'pc-1', available: true },
    'pc-2': { id: 'pc-2', available: false, reason: 'Machine is offline', wake: true },
  } } },
};

test('all-machines scope only offers a machine chooser, never an action', () => {
  const html = view({ snapshot, pcs, scope: 'all' });
  assert.match(html, /data-fm="select" data-id="pc-1"/);
  assert.match(html, /Disabled on this machine/);
  assert.match(html, /Can be woken/);
  assert.doesNotMatch(html, /data-fm="(preview|confirm)"/);
});

test('one machine lists allowed operations and marks unavailable ones explicitly', () => {
  const html = view({ snapshot, pcs, scope: 'pc-1' });
  assert.match(html, /data-kind="service-restart"/);
  assert.match(html, /&lt;hog&gt; · PID 7/);
  assert.doesNotMatch(html, /<hog>/);
  assert.match(html, /No cleanup roots allowlisted/);
  assert.match(html, /Check origin\/main/);
  assert.doesNotMatch(html, /data-kind="wake"/);
});

test('unavailable and offline machines explain why, with wake when known', () => {
  assert.match(view({ snapshot, pcs, scope: 'local' }), /Unavailable on host: Disabled on this machine/);
  const off = view({ snapshot, pcs, scope: 'pc-2' });
  assert.match(off, /Machine is offline/);
  assert.match(off, /data-kind="wake"/);
  assert.match(view({ snapshot: { pcs }, pcs, scope: 'pc-1' }), /has not loaded the management module/);
});

test('confirmation stays disabled until the hostname is typed and buttons lock while a preview is open', () => {
  const preview = { previewId: 'x', kind: 'service-restart', plan: { service: 't3code.service', method: 'systemctl --user' }, confirmPhrase: 'studio', expiresAt: Date.now() + 60_000, typed: 'stu' };
  let html = view({ snapshot, pcs, scope: 'pc-1', state: { preview } });
  assert.match(html, /data-fm="confirm" disabled/);
  assert.match(html, /data-kind="service-restart" data-i="0" disabled/);
  html = view({ snapshot, pcs, scope: 'pc-1', state: { preview: { ...preview, typed: 'studio' } } });
  assert.doesNotMatch(html, /data-fm="confirm" disabled/);
});

test('plan summaries escape remote data', () => {
  assert.match(planSummary('storage-cleanup', { count: 3, bytes: 2048, olderThanDays: 7, target: 'npm', sample: ['<a>'] }), /&lt;a&gt;/);
  assert.match(planSummary('monitor-update', { current: 'a'.repeat(40), target: 'b'.repeat(40), commits: 1, subject: '<x>' }), /aaaaaaaa.*bbbbbbbb.*&lt;x&gt;/);
  assert.deepEqual(targetValue('process-stop', { pid: 7, start: 'Mon', comm: 'x' }), { pid: 7, start: 'Mon' });
});

test('render clears itself outside the Machine view', () => {
  let cleared = false;
  render({ replaceChildren: () => { cleared = true; } }, { snapshot, pcs, scope: 'pc-1', view: 'overview' });
  assert.ok(cleared);
});
