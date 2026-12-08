import assert from 'node:assert/strict';
import test from 'node:test';

import { createIsolator } from '../src/isolate.js';

test('a failing collector reuses its last good value and logs once per outage', async () => {
  const logs = [];
  const iso = createIsolator((m) => logs.push(m));
  assert.equal(await iso.run('a', async () => 1), 1);
  assert.equal(await iso.run('a', async () => { throw new Error('boom'); }), 1);
  assert.equal(await iso.run('a', () => Promise.reject(new Error('boom'))), 1);
  assert.equal(logs.length, 1);
  assert.equal(await iso.run('a', async () => 2), 2);
  assert.match(logs[1], /recovered/);
});

test('a collector that never succeeded still rejects (async) or falls back (sync)', async () => {
  const iso = createIsolator(() => {});
  await assert.rejects(iso.run('x', async () => { throw new Error('nope'); }), /nope/);
  assert.equal(iso.runSync('y', () => { throw new Error('nope'); }, 'fallback'), 'fallback');
  assert.equal(iso.runSync('y', () => 'good', 'fallback'), 'good');
  assert.equal(iso.runSync('y', () => { throw new Error('later'); }, 'fallback'), 'good');
});
