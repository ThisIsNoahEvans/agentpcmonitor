import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createHistory, parseLines } from '../src/history/store.js';

const T0 = Date.UTC(2026, 0, 1, 12, 0, 0);
const tiers = [
  { name: 'fine', stepMs: 5_000, retentionMs: 3_600_000 },
  { name: 'medium', stepMs: 60_000, retentionMs: 86_400_000 },
  { name: 'coarse', stepMs: 900_000, retentionMs: 30 * 86_400_000 },
];
const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'apm-hist-'));
const read = (dir, name) => fs.readFile(path.join(dir, `history-${name}.ndjson`), 'utf8');

test('downsampling averages samples into buckets', async () => {
  const dir = await tmp();
  let now = T0;
  const h = createHistory({ dir, tiers, now: () => now });
  await h.load();
  h.record({ cpu: 10, mem: 50 }, T0);
  h.record({ cpu: 30, mem: 50 }, T0 + 2_000);
  h.record({ cpu: 99 }, T0 + 5_000); // next fine bucket flushes the first
  await h.drain();
  const lines = parseLines(await read(dir, 'fine'));
  assert.deepEqual(lines, [{ t: T0, cpu: 20, mem: 50 }]);
  now = T0 + 6_000;
  assert.deepEqual(h.query('cpu', '1h').points, [[T0, 20]]);
});

test('minute tier aggregates across fine buckets', async () => {
  const dir = await tmp();
  const h = createHistory({ dir, tiers, now: () => T0 + 130_000 });
  await h.load();
  for (let s = 0; s < 60; s += 5) h.record({ cpu: s < 30 ? 0 : 100 }, T0 + s * 1000);
  h.record({ cpu: 1 }, T0 + 60_000);
  await h.drain();
  assert.deepEqual(parseLines(await read(dir, 'medium')), [{ t: T0, cpu: 50 }]);
});

test('history persists across restarts', async () => {
  const dir = await tmp();
  const a = createHistory({ dir, tiers, now: () => T0 + 20_000 });
  await a.load();
  a.record({ disk: 40 }, T0);
  a.record({ disk: 41 }, T0 + 5_000);
  a.record({ disk: 42 }, T0 + 10_000);
  await a.drain();
  const b = createHistory({ dir, tiers, now: () => T0 + 20_000 });
  await b.load();
  assert.deepEqual(b.query('disk', '1h').points, [[T0, 40], [T0 + 5_000, 41]]);
});

test('rotation keeps files bounded', async () => {
  const dir = await tmp();
  const small = [{ name: 'fine', stepMs: 5_000, retentionMs: 50_000 }]; // capacity 10
  let now = T0;
  const h = createHistory({ dir, tiers: small, now: () => now });
  await h.load();
  for (let i = 0; i < 100; i++) {
    now = T0 + i * 5_000;
    h.record({ cpu: i }, now);
  }
  await h.drain();
  const lines = parseLines(await read(dir, 'fine'));
  assert.ok(lines.length <= 15, `file has ${lines.length} lines`);
  assert.ok(h.tiers[0].points.length <= 15);
  assert.equal(lines.at(-1).cpu, 98);
});

test('corrupt and torn lines are skipped and the file is healed', async () => {
  const dir = await tmp();
  const file = path.join(dir, 'history-fine.ndjson');
  const good = (t, cpu) => JSON.stringify({ t, cpu });
  await fs.writeFile(file, `${good(T0, 1)}\nnot json\n\n{"t":"x"}\n${good(T0 + 5_000, 2)}\n{"t":17000000`);
  const h = createHistory({ dir, tiers, now: () => T0 + 10_000 });
  await h.load();
  assert.deepEqual(h.query('cpu', '1h').points, [[T0, 1], [T0 + 5_000, 2]]);
  assert.equal(parseLines(await fs.readFile(file, 'utf8')).length, 2);
  assert.ok(!(await fs.readFile(file, 'utf8')).includes('not json'));
});

test('expired points are dropped and bad queries rejected', async () => {
  const dir = await tmp();
  await fs.writeFile(path.join(dir, 'history-fine.ndjson'), `${JSON.stringify({ t: T0 - 2 * 3_600_000, cpu: 1 })}\n`);
  const h = createHistory({ dir, tiers, now: () => T0 });
  await h.load();
  assert.deepEqual(h.query('cpu', '1h').points, []);
  assert.throws(() => h.query('nope', '1h'));
  assert.throws(() => h.query('cpu', '5y'));
});
