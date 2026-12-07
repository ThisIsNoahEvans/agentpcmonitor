import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { formatDockerDfPayload, formatDockerSize } from '../src/collectors/docker.js';
import { queueDuBytes } from '../src/collectors/duQueue.js';
import { parseProcStat } from '../src/collectors/procScan.js';
import { parseSystemctlBatch } from '../src/collectors/systemdUnits.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('parseProcStat handles spaces and parentheses inside comm', () => {
  // Fields: pid (comm) state ppid pgrp session tty tpgid flags minflt cminflt majflt cmajflt utime stime cutime cstime priority nice num_threads itrealvalue starttime vsize rss
  const line = '12345 (Web (Content) 1) S 999 12345 12345 0 -1 4194304 100 0 0 0 250 50 0 0 20 0 4 0 987654 1000000 1024 0';
  const parsed = parseProcStat(line);
  assert.deepEqual(parsed, {
    pid: 12345,
    ppid: 999,
    comm: 'Web (Content) 1',
    cpuTicks: 300,
    startTime: '987654',
    rssBytes: 1024 * 4096,
  });
  assert.equal(parseProcStat('malformed line'), null);
});

test('parseSystemctlBatch parses multiple units in one output', () => {
  const stdout = [
    'Id=t3code.service',
    'ActiveState=active',
    'SubState=running',
    'MainPID=1001',
    'NRestarts=0',
    'MemoryCurrent=524288000',
    'TasksCurrent=42',
    'CPUUsageNSec=12500000000',
    '',
    'Id=gh-runner@runner-1.service',
    'ActiveState=failed',
    'SubState=failed',
    'MainPID=0',
    'NRestarts=3',
    'MemoryCurrent=[not set]',
    'TasksCurrent=[not set]',
    'CPUUsageNSec=[not set]',
  ].join('\n');

  const map = parseSystemctlBatch(stdout);
  assert.equal(map.size, 2);
  assert.deepEqual(map.get('t3code.service'), {
    unit: 't3code.service',
    active: true,
    activeState: 'active',
    state: 'active',
    subState: 'running',
    nRestarts: 0,
    memoryBytes: 524288000,
    mainPid: 1001,
    tasks: 42,
    cpuTimeSec: 13,
  });
  assert.deepEqual(map.get('gh-runner@runner-1.service'), {
    unit: 'gh-runner@runner-1.service',
    active: false,
    activeState: 'failed',
    state: 'failed',
    subState: 'failed',
    nRestarts: 3,
    memoryBytes: 0,
    mainPid: null,
    tasks: 0,
    cpuTimeSec: 0,
  });
});

test('formatDockerSize and formatDockerDfPayload match Docker CLI decimal formatting', () => {
  assert.equal(formatDockerSize(0), '0B');
  assert.equal(formatDockerSize(512), '512B');
  assert.equal(formatDockerSize(2148974210), '2.149GB');
  assert.equal(formatDockerSize(5510650145), '5.511GB');

  const rows = formatDockerDfPayload({
    ImageUsage: { TotalCount: 6, TotalSize: 2148974210, Reclaimable: 2098709601 },
    Images: [{ Containers: 1 }, { Containers: 0 }],
    Containers: [],
    Volumes: [],
    BuildCacheUsage: { TotalCount: 93, TotalSize: 5560889137, Reclaimable: 5510650145 },
    BuildCache: [],
  });
  assert.equal(rows[0].type, 'Images');
  assert.equal(rows[0].size, '2.149GB');
  assert.equal(rows[0].reclaimable, '2.099GB (97%)');
  assert.equal(rows[0].active, 1);
  assert.equal(rows[3].type, 'Build Cache');
  assert.equal(rows[3].totalCount, 93);
  assert.equal(rows[3].reclaimable, '5.511GB (99%)');
});

test('queueDuBytes measures directory size and deduplicates concurrent requests', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'apm-du-test-'));
  try {
    await fs.writeFile(path.join(tmpDir, 'data.bin'), Buffer.alloc(4096, 1));
    const p1 = queueDuBytes(tmpDir, { priority: 'high' });
    const p2 = queueDuBytes(tmpDir, { priority: 'low' });
    assert.equal(p1, p2, 'concurrent requests for the same path should share one promise');
    const bytes = await p1;
    assert.ok(bytes >= 4096, `expected >= 4096 bytes, got ${bytes}`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

function httpGet(port, urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('server serves gzip+ETag static assets, 304 Not Modified, and delta SSE ticks', async () => {
  const port = 43780 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'src', 'server.js')], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Server failed to start in time')), 10_000);
      child.stdout.on('data', (d) => {
        if (d.toString().includes('listening on')) {
          clearTimeout(timeout);
          resolve();
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timeout);
        reject(new Error(`Server exited early with code ${code}`));
      });
    });

    // 1. Gzip + ETag + 304 on static asset
    const r1 = await httpGet(port, '/app.js?v=10', { 'Accept-Encoding': 'gzip' });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers['content-encoding'], 'gzip');
    assert.ok(r1.headers.etag);
    const unzipped = zlib.gunzipSync(r1.body).toString('utf8');
    assert.ok(unzipped.includes('applyDeltaTick'));

    const r304 = await httpGet(port, '/app.js?v=10', {
      'Accept-Encoding': 'gzip',
      'If-None-Match': r1.headers.etag,
    });
    assert.equal(r304.status, 304);
    assert.equal(r304.body.length, 0);

    // 2. Gzipped /api/stats
    const statsRes = await httpGet(port, '/api/stats', { 'Accept-Encoding': 'gzip' });
    assert.equal(statsRes.status, 200);
    assert.equal(statsRes.headers['content-encoding'], 'gzip');
    const statsJson = JSON.parse(zlib.gunzipSync(statsRes.body).toString('utf8'));
    assert.ok(statsJson.snapshot?.system);
    assert.ok(statsJson.revs);

    // 3. SSE stream: `init` first, then compact delta `tick`s
    const sseResult = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('SSE timed out')), 10_000);
      const req = http.request({ host: '127.0.0.1', port, path: '/api/stream' }, (res) => {
        let buf = '';
        let initEvent = null;
        const tickEvents = [];
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buf += chunk;
          let idx;
          while ((idx = buf.indexOf('\n\n')) !== -1) {
            const block = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const evMatch = block.match(/^event:\s*(\S+)/m);
            const dataMatch = block.match(/^data:\s*(.+)$/m);
            if (!evMatch || !dataMatch) continue;
            if (evMatch[1] === 'init' && !initEvent) {
              initEvent = { rawLen: dataMatch[1].length, data: JSON.parse(dataMatch[1]) };
            } else if (evMatch[1] === 'tick') {
              tickEvents.push({ rawLen: dataMatch[1].length, data: JSON.parse(dataMatch[1]) });
              if (tickEvents.length >= 2) {
                clearTimeout(timeout);
                req.destroy();
                resolve({ initEvent, tickEvents });
                return;
              }
            }
          }
        });
      });
      req.on('error', (err) => {
        if (err.code !== 'ECONNRESET') reject(err);
      });
      req.end();
    });

    assert.ok(sseResult.initEvent, 'should receive init before tick');
    assert.ok(sseResult.initEvent.data.snapshot.limits);
    const tick = sseResult.tickEvents[1];
    assert.ok(tick.data.revs);
    assert.ok(tick.data.system);
    assert.equal(tick.data.snapshot, undefined, 'delta tick should not resend full snapshot');
    const omitted = ['limits', 'runners', 't3', 'processes', 'storage', 'docker'].filter(
      (k) => tick.data[k] === undefined
    );
    assert.ok(omitted.length >= 2, `expected unchanged sections omitted from steady-state delta tick, omitted=${omitted}`);
    // Verify the delta tick is strictly smaller than a full snapshot with the same updated sections
    const fullAfter = { ...sseResult.initEvent.data.snapshot, ...tick.data };
    const fullSize = JSON.stringify({ snapshot: fullAfter, point: tick.data.point }).length;
    assert.ok(
      tick.rawLen < fullSize,
      `delta tick (${tick.rawLen}B) should be smaller than equivalent full snapshot (${fullSize}B)`
    );
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
  }
});
