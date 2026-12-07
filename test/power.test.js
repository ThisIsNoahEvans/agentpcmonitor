import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRaplSampler, discoverRaplDomains, wattsFromCounter } from '../src/collectors/power.js';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/powercap');

test('discovers only package domains', () => {
  assert.deepEqual(discoverRaplDomains(FIX).map((d) => d.id), ['intel-rapl:0']);
});

test('wattsFromCounter: delta, wraparound, first sample', () => {
  assert.equal(wattsFromCounter(1_000_000, 11_000_000, 1000, 1e12), 10);
  assert.equal(wattsFromCounter(99_000_000, 1_000_000, 2000, 100_000_000), 1);
  assert.equal(wattsFromCounter(null, 5, 1000, 100), null);
  assert.equal(wattsFromCounter(10, 5, 1000, null), null);
  assert.equal(wattsFromCounter(1, 2, 0, 100), null);
});

test('sampler: first sample has no watts, then computes, handles wrap', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rapl-'));
  const d = path.join(dir, 'intel-rapl:0');
  fs.mkdirSync(d);
  fs.writeFileSync(path.join(d, 'name'), 'package-0');
  fs.writeFileSync(path.join(d, 'max_energy_range_uj'), '100000000');
  const set = (v) => fs.writeFileSync(path.join(d, 'energy_uj'), String(v));
  let t = 0;
  const sample = createRaplSampler({ dir, now: () => t });
  set(50_000_000);
  assert.deepEqual(sample(), { available: true, watts: null });
  t = 2000; set(70_000_000);
  assert.deepEqual(sample(), { available: true, watts: 10 });
  t = 4000; set(10_000_000); // wrapped: 40M uj in 2s
  assert.deepEqual(sample(), { available: true, watts: 20 });
  fs.rmSync(dir, { recursive: true });
});

test('sampler: unreadable and missing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rapl-'));
  assert.equal(createRaplSampler({ dir })().reason, 'unsupported');
  fs.mkdirSync(path.join(dir, 'intel-rapl:0'));
  const r = createRaplSampler({ dir })();
  assert.equal(r.available, false);
  assert.equal(r.reason, 'unreadable');
  assert.ok(r.hint);
  fs.rmSync(dir, { recursive: true });
});
