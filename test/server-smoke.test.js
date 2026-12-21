import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { linuxServerSkipReason, stopChild, waitForServerReady } from './helpers/serverProcess.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function get(port, p, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

test('server boots on an isolated port and serves stable API shapes', { skip: linuxServerSkipReason(), timeout: 60_000 }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'apm-smoke-'));
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: root,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', APM_DATA_DIR: dir, APM_HISTORY: 'off' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    await waitForServerReady(child, { readyText: 'listening', timeoutMs: 40_000 });
    assert.equal((await get(port, '/api/health')).status, 200);

    const plain = await get(port, '/api/stats');
    const stats = JSON.parse(plain.body);
    assert.ok(stats.snapshot.system && stats.snapshot.limits && stats.snapshot.forecasts);
    assert.ok(Array.isArray(stats.history));

    const gz = await get(port, '/api/stats', { 'accept-encoding': 'gzip' });
    assert.equal(gz.headers['content-encoding'], 'gzip');
    assert.deepEqual(Object.keys(JSON.parse(zlib.gunzipSync(gz.body))), Object.keys(stats));

    for (const p of ['/api/limits', '/api/forecasts']) {
      const r = await get(port, p);
      assert.equal(r.status, 200);
      assert.equal(typeof JSON.parse(r.body), 'object');
    }
    assert.equal((await get(port, '/api/nope')).status, 404);
    assert.equal((await get(port, '/api/history?metric=bogus&range=1h')).status, 400);
  } finally {
    await stopChild(child, { timeoutMs: 8_000 });
    await rm(dir, { recursive: true, force: true });
  }
});
