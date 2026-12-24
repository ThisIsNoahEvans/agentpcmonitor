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
import { buildDuCommand, createDuQueue, execDu, parseDuOutput, queueDuBytes } from '../src/collectors/duQueue.js';
import { parseProcStat } from '../src/collectors/procScan.js';
import { classifyRunner, confirmGithubOffline } from '../src/collectors/runners.js';
import { parseSystemctlBatch } from '../src/collectors/systemdUnits.js';
import {
  createBoundedTextBuffer,
  linuxServerSkipReason,
  stopChild,
  waitForServerReady,
} from './helpers/serverProcess.js';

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

test('a cleanly stopped on-demand runner is on standby, not down', () => {
  const service = (over) => ({ active: false, activeState: 'inactive', unitFileState: 'disabled', result: 'success', ...over });
  assert.equal(classifyRunner(service()), 'standby');
  assert.equal(classifyRunner(service({ activeState: 'deactivating' })), 'standby');
  assert.equal(classifyRunner(service({ active: true, activeState: 'active' })), 'idle');
  assert.equal(classifyRunner(service({ active: true, activeState: 'active' }), true), 'busy');
  // Always-on runner stopped, a crash, a crash loop, and an unreadable unit are all real problems.
  assert.equal(classifyRunner(service({ unitFileState: 'enabled' })), 'down');
  assert.equal(classifyRunner(service({ activeState: 'failed', result: 'exit-code' })), 'down');
  assert.equal(classifyRunner(service({ activeState: 'activating', result: 'exit-code' })), 'down');
  assert.equal(classifyRunner(service({ activeState: 'unknown', unitFileState: 'unknown', result: 'unknown' })), 'down');
});

test('GitHub offline needs two samples in a row while the service runs', () => {
  const seen = new Map();
  const check = (sampleAt, status, serviceActive = true) => confirmGithubOffline('r', { serviceActive, status, sampleAt }, seen);
  assert.equal(check(1, 'offline', false), false); // on standby
  assert.equal(check(1, 'offline'), false); // just started: the sample predates it
  assert.equal(check(1, 'offline'), false); // same sample again
  assert.equal(check(2, 'online'), false);
  assert.equal(check(3, 'offline'), false);
  assert.equal(check(4, 'offline'), true);
  assert.equal(check(5, 'online'), false);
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
    'UnitFileState=enabled',
    'Result=exit-code',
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
    unitFileState: 'unknown',
    result: 'unknown',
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
    unitFileState: 'enabled',
    result: 'exit-code',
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

test('buildDuCommand and parseDuOutput select Linux -sb vs macOS/BSD -sk units', () => {
  assert.deepEqual(
    buildDuCommand('/tmp/fixture', { platform: 'linux', hasIonice: true, hasNice: true }),
    {
      cmd: '/usr/bin/ionice',
      args: ['-c', '3', '/usr/bin/nice', '-n', '19', 'du', '-sb', '--', '/tmp/fixture'],
      unitMultiplier: 1,
    }
  );
  assert.deepEqual(
    buildDuCommand('/tmp/fixture', { platform: 'darwin', hasIonice: false, hasNice: true }),
    {
      cmd: '/usr/bin/nice',
      args: ['-n', '19', 'du', '-sk', '--', '/tmp/fixture'],
      unitMultiplier: 1024,
    }
  );
  assert.deepEqual(
    buildDuCommand('/tmp/fixture', { platform: 'darwin', hasIonice: false, hasNice: false }),
    {
      cmd: 'du',
      args: ['-sk', '--', '/tmp/fixture'],
      unitMultiplier: 1024,
    }
  );

  assert.equal(parseDuOutput('4096\t/tmp/fixture\n', 1), 4096);
  assert.equal(parseDuOutput('4\t/tmp/fixture\n', 1024), 4096);
  assert.equal(parseDuOutput('0\t/tmp/empty\n', 1024), 0);
  assert.equal(parseDuOutput('', 1024), null);
  assert.equal(parseDuOutput('du: illegal option -- b\n', 1024), null);
  assert.equal(parseDuOutput('-4\t/tmp/bad\n', 1024), null);
});

test('execDu and createDuQueue handle macOS/Linux branches, dedup, and distinguish command errors', async () => {
  const calls = [];
  const darwinBytes = await execDu('/tmp/mac-fixture', {
    platform: 'darwin',
    hasIonice: false,
    hasNice: true,
    execFileFn: async (cmd, args) => {
      calls.push({ cmd, args });
      return { stdout: '4\t/tmp/mac-fixture\n' };
    },
  });
  assert.equal(darwinBytes, 4096);
  assert.deepEqual(calls[0], {
    cmd: '/usr/bin/nice',
    args: ['-n', '19', 'du', '-sk', '--', '/tmp/mac-fixture'],
  });

  // Real du -sk works cleanly on a 4096-byte fixture regardless of host OS,
  // and real du errors on a missing path reject instead of returning 0
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'apm-du-bsd-'));
  try {
    await fs.writeFile(path.join(tmpDir, 'data.bin'), Buffer.alloc(4096, 1));
    const bsdModeBytes = await execDu(tmpDir, { platform: 'darwin', hasIonice: false, hasNice: false });
    assert.ok(bsdModeBytes >= 4096, `expected >= 4096 bytes in -sk mode, got ${bsdModeBytes}`);
    await assert.rejects(
      execDu(path.join(tmpDir, 'missing-dir'), { platform: 'darwin', hasIonice: false, hasNice: false }),
      (err) => err && err.code !== 0
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  // Genuine 0-byte output resolves 0 without triggering error handling
  const zeroBytes = await execDu('/tmp/empty', {
    platform: 'darwin',
    hasIonice: false,
    hasNice: false,
    execFileFn: async () => ({ stdout: '0\t/tmp/empty\n' }),
  });
  assert.equal(zeroBytes, 0);

  // Command errors and malformed output are distinguished rather than treated as valid 0 measurements
  await assert.rejects(
    execDu('/tmp/missing', {
      platform: 'darwin',
      hasIonice: false,
      hasNice: false,
      execFileFn: async () => {
        const err = new Error('du failed');
        err.code = 1;
        err.stderr = 'du: /tmp/missing: No such file or directory';
        throw err;
      },
    }),
    (err) => err.code === 1 && err.stderr.includes('No such file or directory')
  );
  await assert.rejects(
    execDu('/tmp/bad-output', {
      platform: 'darwin',
      hasIonice: false,
      hasNice: false,
      execFileFn: async () => ({ stdout: 'not-a-number\t/tmp/bad-output\n' }),
    }),
    (err) => err.code === 'EDU_PARSE'
  );

  // Queue deduplicates concurrent requests, reports command errors via onError, and does not report genuine 0
  const errors = [];
  let execCount = 0;
  const queued = createDuQueue({
    platform: 'darwin',
    hasIonice: false,
    hasNice: false,
    interJobPauseMs: 0,
    onError: (err, targetPath) => errors.push({ code: err.code, targetPath }),
    execFileFn: async (_cmd, args) => {
      execCount += 1;
      const target = args.at(-1);
      await new Promise((r) => setTimeout(r, 10));
      if (target === '/tmp/missing') {
        const err = new Error('ENOENT');
        err.code = 1;
        throw err;
      }
      if (target === '/tmp/empty') return { stdout: '0\t/tmp/empty\n' };
      return { stdout: '8\t' + target + '\n' };
    },
  });

  const a = queued('/tmp/shared');
  const b = queued('/tmp/shared');
  assert.equal(a, b);
  assert.equal(await a, 8192);
  assert.equal(execCount, 1);

  assert.equal(await queued('/tmp/empty'), 0);
  assert.equal(errors.length, 0, 'genuine 0-byte directory should not trigger onError');

  assert.equal(await queued('/tmp/missing'), 0);
  assert.deepEqual(errors, [{ code: 1, targetPath: '/tmp/missing' }]);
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

test('server startup helper fails promptly with bounded stderr and cleanup does not hang after early exit', async () => {
  // 1. Early exit before startup rejects promptly with stderr diagnostics and stopChild returns immediately
  const earlyExitChild = spawn(
    process.execPath,
    ['-e', 'process.stderr.write("ENOENT: /proc/stat missing\\n"); process.exit(2);'],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );
  const startMs = Date.now();
  try {
    await assert.rejects(
      waitForServerReady(earlyExitChild, { readyText: 'listening on', timeoutMs: 5_000 }),
      (err) =>
        err.message.includes('Server exited early with code 2') &&
        err.message.includes('ENOENT: /proc/stat missing')
    );
  } finally {
    await stopChild(earlyExitChild, { timeoutMs: 2_000 });
  }
  assert.ok(Date.now() - startMs < 3_000, 'early exit + cleanup should finish promptly without hanging');
  assert.equal(earlyExitChild.exitCode, 2);

  // 2. Large stderr output is bounded
  const noisyChild = spawn(
    process.execPath,
    ['-e', 'process.stderr.write("boom-header\\n" + "x".repeat(16384)); process.exit(1);'],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );
  try {
    await assert.rejects(
      waitForServerReady(noisyChild, { readyText: 'listening on', timeoutMs: 5_000, maxStderrBytes: 256 }),
      (err) => {
        const idx = err.message.indexOf('\nstderr:\n');
        assert.ok(idx !== -1, 'expected stderr section in error message');
        const stderrSection = err.message.slice(idx + '\nstderr:\n'.length);
        assert.ok(stderrSection.length <= 256, `expected stderr <= 256 chars, got ${stderrSection.length}`);
        assert.ok(stderrSection.includes('boom-header'));
        assert.ok(stderrSection.endsWith('...[truncated]'));
        return true;
      }
    );
  } finally {
    await stopChild(noisyChild, { timeoutMs: 2_000 });
  }

  // 3. stopChild handles already-exited (by signal) and still-running children cleanly
  const signaledChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve) => {
    signaledChild.once('exit', resolve);
    signaledChild.kill('SIGKILL');
  });
  assert.equal(signaledChild.signalCode, 'SIGKILL');
  await stopChild(signaledChild, { timeoutMs: 1_000 });

  const runningChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await stopChild(runningChild, { timeoutMs: 2_000 });
  assert.ok(runningChild.exitCode !== null || runningChild.signalCode !== null);

  // 4. Bounded text buffer and Linux-only skip helper distinguish platforms
  const buf = createBoundedTextBuffer(64);
  buf.append('short message');
  assert.equal(buf.truncated, false);
  assert.equal(buf.format(), 'short message');

  assert.equal(linuxServerSkipReason('linux'), false);
  assert.equal(typeof linuxServerSkipReason('darwin'), 'string');
  assert.match(linuxServerSkipReason('darwin'), /Linux-only/i);
});

test('server serves gzip+ETag static assets, 304 Not Modified, and delta SSE ticks', { skip: linuxServerSkipReason() }, async () => {
  // An empty data dir, so a dashboard key on this machine does not turn sign-in on.
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'apm-static-'));
  const port = 43780 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'src', 'server.js')], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', APM_AUTH: 'off', APM_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitForServerReady(child, { readyText: 'listening on', timeoutMs: 10_000 });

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
    await stopChild(child);
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
