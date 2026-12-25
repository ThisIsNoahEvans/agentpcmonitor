// Access boundaries against src/server.js itself. The server reads /proc, so this
// runs on Linux only; transport-access.test.js covers the same rules on any OS.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { run as cli } from '../src/transport/cli.js';
import { FLEET_NAMES } from '../src/transport/extensions.js';
import { linuxServerSkipReason, stopChild, waitForServerReady } from './helpers/serverProcess.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function boot(env) {
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: root,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', APM_HISTORY: 'off', APM_SSH_PCS: '', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    await waitForServerReady(child, { readyText: 'listening', timeoutMs: 40_000 });
  } catch (err) {
    await stopChild(child, { timeoutMs: 8_000 });
    throw err;
  }
  return { base: `http://127.0.0.1:${port}`, stop: () => stopChild(child, { timeoutMs: 8_000 }) };
}

test('server.js enforces sign-in, roles, CSRF and keeps pcs + fleet in snapshots', { skip: linuxServerSkipReason(), timeout: 90_000 }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'apm-srv-'));
  const homeDir = path.join(dir, 'home');
  const staleCacheDir = path.join(homeDir, 't3-tmp', 'node-compile-cache');
  const staleCacheFile = path.join(staleCacheDir, 'stale.cache');
  await mkdir(staleCacheDir, { recursive: true });
  await writeFile(staleCacheFile, 'stale-cache-entry');
  const staleTime = new Date(Date.now() - 48 * 3600 * 1000);
  await utimes(staleCacheFile, staleTime, staleTime);

  const out = [];
  cli(['keys', 'add', '--role', 'admin', '--label', 'a'], { dir, print: (s) => out.push(s) });
  cli(['keys', 'add', '--role', 'viewer', '--label', 'v'], { dir, print: (s) => out.push(s) });
  const [adminKey, viewerKey] = out.map((s) => /apm_[0-9a-f]{12}_\S+/.exec(s)[0]);
  const srv = await boot({
    HOME: homeDir,
    APM_DATA_DIR: dir,
    APM_FLEET_DIR: path.join(root, 'test/fixtures/fleet-ok'),
    APM_HYGIENE_HOME: homeDir,
    T3CODE_HOME: path.join(homeDir, '.t3'),
    APM_RUNNERS_DIR: path.join(homeDir, 'actions-runner'),
    APM_T3_TMP_DIR: path.join(homeDir, 't3-tmp'),
    APM_GO_CACHE_DIR: path.join(homeDir, 'go-cache'),
    APM_DEV_DIR: path.join(homeDir, 'dev'),
    CODEX_HOME: path.join(homeDir, '.codex'),
  });
  const call = (p, init = {}) => fetch(srv.base + p, { redirect: 'manual', ...init });
  try {
    assert.equal((await call('/api/stats')).status, 401);
    assert.equal((await call('/api/stream')).status, 401);
    assert.equal((await call('/api/alerts')).status, 401);
    assert.equal((await call('/api/actions')).status, 401);
    assert.equal((await call('/', { headers: { accept: 'text/html' } })).status, 303);
    assert.deepEqual(await (await call('/api/health')).json(), { ok: true });

    const v = { authorization: `Bearer ${viewerKey}` };
    const a = { authorization: `Bearer ${adminKey}` };
    const mcp = (message, headers = {}) => call('/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json', ...v, ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', ...message }),
    });
    assert.equal((await call('/mcp', { headers: v })).status, 405);
    assert.equal((await mcp({ id: 1, method: 'ping' }, { authorization: 'Bearer apm_invalid' })).status, 401);
    assert.equal((await mcp({ id: 1, method: 'ping' }, { origin: 'https://other.invalid' })).status, 403);
    assert.equal((await mcp({ method: 'notifications/initialized' })).status, 202);
    const machines = await (await mcp({ id: 2, method: 'tools/call', params: { name: 'list_machines' } })).json();
    assert.equal(JSON.parse(machines.result.content[0].text).data[0].id, 'local');
    const stats = await (await call('/api/stats', { headers: v })).json();
    assert.equal(stats.snapshot.pcs[0].id, 'local', 'pcs always includes local, even with no SSH peers');
    assert.equal(stats.snapshot.fleet.health.pcs, stats.snapshot.pcs.length);
    assert.equal((await call('/api/storage/cleanup?dry=1', { method: 'POST', headers: v })).status, 403);
    assert.equal((await call('/api/limits/refresh', { method: 'POST', headers: v })).status, 403);
    const cleanupRes = await call('/api/storage/cleanup?dry=1', { method: 'POST', headers: a });
    assert.equal(cleanupRes.status, 200);
    const cleanup = await cleanupRes.json();
    assert.equal(cleanup.ok, true);
    assert.equal(cleanup.result.dryRun, true);
    assert.equal(cleanup.result.actionCount, 1);
    assert.equal(cleanup.result.actions[0].category, 'node-compile-cache');
    assert.equal(cleanup.result.actions[0].path, staleCacheDir);
    assert.ok(await stat(staleCacheFile), 'dry-run does not delete files');

    const login = await call('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', origin: srv.base }, body: JSON.stringify({ key: viewerKey }) });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    assert.equal((await mcp({ id: 3, method: 'ping' }, { authorization: '', cookie, origin: srv.base })).status, 401);
    assert.equal((await call('/api/push/thresholds', { method: 'POST', headers: { cookie, origin: srv.base, 'content-type': 'application/json' }, body: '{}' })).status, 403);
    assert.equal((await call('/api/push/subscribe', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' })).status, 403, 'no Origin');
    // Every fleet feature UI is served (as JS) after sign-in, and only after it.
    for (const name of FLEET_NAMES) {
      const p = `/fleet-${name}.js`;
      assert.equal((await call(p)).status, 401, `${p} without sign-in`);
      const r = await call(p, { headers: { cookie } });
      assert.equal(r.status, 200, p);
      assert.match(r.headers.get('content-type'), /^application\/javascript/, p);
      assert.match(await r.text(), /export\s+(async\s+)?function\s+render|export\s*\{[^}]*render/, `${p} exports render`);
    }
    const who = await (await call('/api/fleet/health', { method: 'POST', headers: { cookie, origin: srv.base, 'content-type': 'application/json' }, body: '{"op":"whoami"}' })).json();
    assert.equal(who.role, 'viewer');
  } finally {
    await srv.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('the shell can load every fleet UI: server routes and service-worker cache list each one', async () => {
  const server = await readFile(path.join(root, 'src/server.js'), 'utf8');
  const sw = await readFile(path.join(root, 'src/public/sw.js'), 'utf8');
  assert.match(server, /FLEET_NAMES\.map\(\(name\) => \[`\/fleet-\$\{name\}\.js`/);
  for (const name of FLEET_NAMES) {
    await readFile(path.join(root, 'src/public', `fleet-${name}.js`)); // exists
    assert.ok(sw.includes(`'/fleet-${name}.js'`), `sw.js caches /fleet-${name}.js`);
  }
});

test('stdio bridge forwards authenticated requests and keeps notifications silent', { skip: linuxServerSkipReason() }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'apm-stdio-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const out = [];
  cli(['keys', 'add', '--role', 'viewer'], { dir, print: s => out.push(s) });
  const key = /apm_[0-9a-f]{12}_\S+/.exec(out[0])[0];
  const srv = await boot({ HOME: dir, APM_DATA_DIR: dir, T3CODE_HOME: path.join(dir, '.t3') });
  t.after(srv.stop);
  const bridge = spawn(process.execPath, ['src/mcp/stdio.js'], {
    cwd: root, env: { ...process.env, APM_MCP_HOST: srv.base, APM_MCP_KEY: key },
  });
  const messages = [
    { id: 0, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
    { method: 'notifications/initialized' },
    { id: 1, method: 'tools/list' },
    { id: 2, method: 'tools/call', params: { name: 'alerts' } },
  ];
  bridge.stdin.end(messages.map(m => JSON.stringify({ jsonrpc: '2.0', ...m })).join('\n') + '\n');
  let text = '';
  for await (const chunk of bridge.stdout) text += chunk;
  assert.ok(!text.includes(key));
  const replies = text.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(replies.map(r => r.id), [0, 1, 2]);
  assert.equal(replies[0].result.protocolVersion, '2025-03-26');
  assert.ok(replies[1].result.tools.some(t => t.name === 'ai_accounts'));
  assert.ok(Array.isArray(JSON.parse(replies[2].result.content[0].text).data.alerts));
});
