// Access boundaries through real HTTP. The harness wires createTransport() the same
// way src/server.js does (gate -> static -> transport routes -> app routes), so it
// runs on any OS; transport-server.test.js repeats the key checks against
// src/server.js itself on Linux.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAuthStore } from '../src/transport/auth.js';
import { pair, runCompanion } from '../src/transport/companion.js';
import { createTransport } from '../src/transport/index.js';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

async function readJsonBody(req, limit = 16 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new Error('Request body too large');
    chunks.push(c);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
}

async function sendJson(req, res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

async function harness(env = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-access-'));
  let snapshot = { ts: Date.now(), system: { host: { hostname: 'hub' }, cpu: {}, memory: {} }, storage: { filesystems: [] } };
  const transport = await createTransport({
    dataDir, env, host: '127.0.0.1', sendJson, readJsonBody, getSnapshot: () => snapshot,
    fleetDir: path.join(fixtures, 'fleet-ok'), log: () => {},
  });
  const streams = new Set();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (transport.gate(req, res, url)) return;
    if (url.pathname === '/app.js') return res.end('// app');
    if (await transport.handle(req, res, url)) return;
    if (url.pathname === '/api/stats') {
      snapshot = { ...snapshot, ts: Date.now() };
      snapshot.pcs = transport.decoratePcs(snapshot, []);
      snapshot.fleet = await transport.sampleFleet(snapshot);
      return sendJson(req, res, 200, { snapshot });
    }
    if (url.pathname === '/api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': connected\n\n');
      res.apmIdentity = req.apmIdentity;
      streams.add(res);
      req.on('close', () => streams.delete(res));
      return undefined;
    }
    if (req.method === 'POST' && ['/api/storage/cleanup', '/api/push/subscribe', '/api/push/thresholds'].includes(url.pathname)) {
      return sendJson(req, res, 200, { ok: true, reached: url.pathname });
    }
    return sendJson(req, res, 404, { error: 'Not found' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const tick = () => {
    for (const res of streams) {
      if (!transport.stillValid(res.apmIdentity)) { streams.delete(res); res.end(); } else res.write(': ping\n\n');
    }
  };
  return {
    base, dataDir, transport, tick,
    auth: createAuthStore({ dir: dataDir }),
    async close() {
      for (const s of streams) s.end();
      transport.close();
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function call(base, p, { method = 'GET', headers = {}, body } = {}) {
  return fetch(base + p, {
    method, redirect: 'manual',
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const same = (base) => ({ origin: base });

async function login(h, key) {
  const res = await call(h.base, '/api/auth/login', { method: 'POST', headers: same(h.base), body: { key } });
  assert.equal(res.status, 200);
  return res.headers.get('set-cookie').split(';')[0];
}

test('loopback without keys keeps the legacy open dashboard, but key management stays CLI-only', async () => {
  const h = await harness();
  try {
    assert.equal((await call(h.base, '/api/stats')).status, 200);
    const s = await (await call(h.base, '/api/auth/session')).json();
    assert.equal(s.mode, 'off');
    assert.equal(s.authenticated, false);
    assert.equal((await call(h.base, '/api/auth/keys', { method: 'POST', headers: same(h.base), body: { role: 'admin' } })).status, 403);
    assert.equal((await call(h.base, '/api/storage/cleanup', { method: 'POST', headers: { origin: 'https://evil.example' } })).status, 403, 'CSRF still applies');
    const remote = await call(h.base, '/api/fleet/health', { method: 'POST', headers: same(h.base), body: { op: 'remote', pcId: 'c-x', echo: 1 } });
    assert.equal(remote.status, 403, 'remote op refused: auth off is never admin to modules');
    const who = await (await call(h.base, '/api/fleet/health', { method: 'POST', headers: same(h.base), body: { op: 'whoami' } })).json();
    assert.equal(who.role, 'viewer', 'auth off gives modules at most viewer');
    const mgmt = await call(h.base, '/api/fleet/management', { method: 'POST', headers: same(h.base), body: { op: 'wake' } });
    assert.equal(mgmt.status, 403, 'management needs a signed-in admin even with auth off');
  } finally { await h.close(); }
});

test('with keys: unauthenticated requests are refused everywhere except sign-in and liveness', async () => {
  const h = await harness();
  try {
    h.auth.createKey({ role: 'admin', label: 'a' });
    await new Promise((r) => setTimeout(r, 1100)); // server re-reads auth.json within a second
    for (const p of ['/api/stats', '/api/stream', '/api/auth/keys', '/app.js']) assert.equal((await call(h.base, p)).status, 401, p);
    const page = await call(h.base, '/', { headers: { accept: 'text/html' } });
    assert.equal(page.status, 303);
    assert.equal(page.headers.get('location'), '/login');
    for (const p of ['/api/push/subscribe', '/api/storage/cleanup', '/api/fleet/health']) {
      assert.equal((await call(h.base, p, { method: 'POST', headers: same(h.base), body: {} })).status, 401, p);
    }
    assert.equal((await call(h.base, '/login')).status, 200);
    assert.equal((await call(h.base, '/api/health')).status, 404, 'harness has no health route; gate let it through');
    assert.equal((await call(h.base, '/api/companion/report', { method: 'POST', body: { pc: { hostname: 'x' } } })).status, 401);
    const bad = await call(h.base, '/api/auth/login', { method: 'POST', headers: same(h.base), body: { key: 'apm_000000000000_' + 'x'.repeat(43) } });
    assert.equal(bad.status, 401);
  } finally { await h.close(); }
});

test('viewer vs admin, CSRF on cookie sessions, and revocation closing live streams', async () => {
  const h = await harness({ APM_REMOTE_COMMANDS: '1' });
  try {
    const admin = h.auth.createKey({ role: 'admin', label: 'admin' });
    const viewer = h.auth.createKey({ role: 'viewer', label: 'viewer' });
    await new Promise((r) => setTimeout(r, 1100));
    const vc = await login(h, viewer.key);
    const ac = await login(h, admin.key);

    assert.equal((await call(h.base, '/api/stats', { headers: { cookie: vc } })).status, 200);
    assert.equal((await call(h.base, '/api/push/subscribe', { method: 'POST', headers: { cookie: vc, ...same(h.base) }, body: {} })).status, 200);
    for (const p of ['/api/storage/cleanup', '/api/push/thresholds', '/api/auth/keys', '/api/auth/pair']) {
      assert.equal((await call(h.base, p, { method: 'POST', headers: { cookie: vc, ...same(h.base) }, body: {} })).status, 403, p);
    }
    assert.equal((await call(h.base, '/api/auth/keys', { headers: { cookie: vc } })).status, 403);
    const who = await (await call(h.base, '/api/fleet/health', { method: 'POST', headers: { cookie: vc, ...same(h.base) }, body: { op: 'whoami' } })).json();
    assert.equal(who.role, 'viewer');
    const vr = await call(h.base, '/api/fleet/health', { method: 'POST', headers: { cookie: vc, ...same(h.base) }, body: { op: 'remote' } });
    assert.equal(vr.status, 403, 'module refuses viewer mutations');
    assert.equal((await call(h.base, '/api/fleet/management', { method: 'POST', headers: { cookie: vc, ...same(h.base) }, body: { op: 'wake' } })).status, 403, 'viewer denied before dispatch');
    const am = await (await call(h.base, '/api/fleet/management', { method: 'POST', headers: { cookie: ac, ...same(h.base) }, body: { op: 'wake' } })).json();
    assert.deepEqual(am, { ran: 'wake', role: 'admin' });
    const { calls } = await import('./fixtures/fleet-ok/management.js');
    assert.deepEqual(calls, ['admin'], 'management only ever dispatched for the admin');

    // CSRF: cookie POST without Origin/Sec-Fetch-Site, or from elsewhere, is refused.
    assert.equal((await call(h.base, '/api/storage/cleanup', { method: 'POST', headers: { cookie: ac } })).status, 403);
    assert.equal((await call(h.base, '/api/storage/cleanup', { method: 'POST', headers: { cookie: ac, origin: 'https://evil.example' } })).status, 403);
    assert.equal((await call(h.base, '/api/storage/cleanup', { method: 'POST', headers: { cookie: ac, ...same(h.base) } })).status, 200);
    assert.equal((await call(h.base, '/api/fleet/health', { method: 'POST', headers: { cookie: ac, ...same(h.base), 'content-type': 'text/plain' }, body: undefined })).status, 415);
    // Bearer keys work for scripts without Origin.
    assert.equal((await call(h.base, '/api/storage/cleanup', { method: 'POST', headers: { authorization: `Bearer ${admin.key}` } })).status, 200);

    // A plain-http request relayed by a local proxy is refused for signed-in use.
    assert.equal((await call(h.base, '/api/stats', { headers: { cookie: vc, 'x-forwarded-proto': 'http' } })).status, 403);

    // Revoking the viewer key ends its sessions and its open stream.
    const ctrl = new AbortController();
    const stream = await fetch(h.base + '/api/stream', { headers: { cookie: vc }, signal: ctrl.signal });
    assert.equal(stream.status, 200);
    const reader = stream.body.getReader();
    await reader.read();
    const revoke = await call(h.base, '/api/auth/keys/revoke', { method: 'POST', headers: { cookie: ac, ...same(h.base) }, body: { id: viewer.id } });
    assert.equal(revoke.status, 200);
    h.tick();
    let ended = false;
    for (let i = 0; i < 5 && !ended; i++) ended = (await reader.read()).done;
    assert.ok(ended, 'stream closed after revocation');
    assert.equal((await call(h.base, '/api/stats', { headers: { cookie: vc } })).status, 401);
    const last = await call(h.base, '/api/auth/keys/revoke', { method: 'POST', headers: { cookie: ac, ...same(h.base) }, body: { id: admin.id } });
    assert.equal(last.status, 409, 'cannot remove the last admin from the browser');
  } finally { await h.close(); }
});

test('companion pairs, reports with extensions, runs allowed commands, and is revocable', { timeout: 15_000 }, async () => {
  const h = await harness({ APM_REMOTE_COMMANDS: '1' });
  const companionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-comp-'));
  let runner;
  try {
    const admin = h.auth.createKey({ role: 'admin', label: 'admin' });
    await new Promise((r) => setTimeout(r, 1100));
    const ac = await login(h, admin.key);
    const { code } = await (await call(h.base, '/api/auth/pair', { method: 'POST', headers: { cookie: ac, ...same(h.base) }, body: { label: 'Win laptop' } })).json();

    await assert.rejects(pair({ dir: companionDir, host: h.base, code: 'AAAA-BBBB-CCCC-DDDD' }), /wrong, used or expired/);
    const paired = await pair({ dir: companionDir, host: h.base, code });
    assert.equal(paired.label, 'Win laptop');
    await assert.rejects(pair({ dir: companionDir, host: h.base, code }), /wrong, used or expired/, 'single use');
    const cfg = JSON.parse(fs.readFileSync(path.join(companionDir, 'companion.json'), 'utf8'));
    if (process.platform !== 'win32') assert.equal((fs.statSync(path.join(companionDir, 'companion.json')).mode & 0o777).toString(8), '600');

    let reports = 0;
    runner = await runCompanion({
      config: cfg,
      probe: async () => { reports += 1; return { hostname: 'winbox', platform: 'Windows', cpu: 12, memory: { total: 8, used: 4 } }; },
      allowCommands: ['health'],
      fleetDir: path.join(fixtures, 'fleet-ok'),
      reportMs: 50,
      log: () => {},
    });
    for (let i = 0; i < 50 && reports < 2; i++) await new Promise((r) => setTimeout(r, 20));

    await call(h.base, '/api/stats', { headers: { cookie: ac } }); // first snapshot starts host collect()
    await new Promise((r) => setTimeout(r, 50));
    const stats = await (await call(h.base, '/api/stats', { headers: { cookie: ac } })).json();
    const pcs = stats.snapshot.pcs;
    assert.equal(pcs[0].id, 'local', 'local always first');
    assert.deepEqual(pcs[0].extensions?.health?.probedHost, 'hub');
    const pc = pcs.find((p) => p.id === paired.pcId);
    assert.equal(pc.status, 'online');
    assert.equal(pc.hostname, 'winbox');
    assert.equal(pc.extensions.health.probedHost, 'winbox', 'companion ran collect() locally');
    assert.deepEqual(pc.commands, ['health']);
    assert.equal(stats.snapshot.fleet.health.pcs, 2);

    const remote = await (await call(h.base, '/api/fleet/health', { method: 'POST', headers: { cookie: ac, ...same(h.base) }, body: { op: 'remote', pcId: paired.pcId, echo: 'hi' } })).json();
    assert.deepEqual(remote, { reply: { echoed: 'hi' } });
    const audit = fs.readFileSync(path.join(h.dataDir, 'access-audit.log'), 'utf8');
    assert.match(audit, /"event":"command".*"ok":true/);
    assert.ok(!audit.includes(admin.key) && !audit.includes('"hi"'), 'no secrets or payloads in the audit log');

    // Revocation: the companion is refused and leaves the fleet.
    const rv = await call(h.base, '/api/auth/companions/revoke', { method: 'POST', headers: { cookie: ac, ...same(h.base) }, body: { id: paired.pcId } });
    assert.equal(rv.status, 200);
    const after = await (await call(h.base, '/api/stats', { headers: { cookie: ac } })).json();
    assert.ok(!after.snapshot.pcs.some((p) => p.id === paired.pcId));
    const refused = await call(h.base, '/api/companion/report', { method: 'POST', headers: { authorization: `Bearer ${cfg.token}` }, body: { pc: { hostname: 'x' } } });
    assert.equal(refused.status, 401);
  } finally {
    await runner?.stop();
    fs.rmSync(companionDir, { recursive: true, force: true });
    await h.close();
  }
});

test('companion commands stay off unless both the host and the companion allow them', async () => {
  const h = await harness({}); // APM_REMOTE_COMMANDS unset
  try {
    const admin = h.auth.createKey({ role: 'admin', label: 'admin' });
    await new Promise((r) => setTimeout(r, 1100));
    const ac = await login(h, admin.key);
    const res = await call(h.base, '/api/fleet/health', { method: 'POST', headers: { cookie: ac, ...same(h.base) }, body: { op: 'remote', pcId: 'c-x', echo: 1 } });
    assert.equal(res.status, 500);
    const s = await (await call(h.base, '/api/auth/session', { headers: { cookie: ac } })).json();
    assert.equal(s.remoteCommands, false);
    assert.equal(s.role, 'admin');
  } finally { await h.close(); }
});

test('APM_AUTH=access: Cloudflare Access visitors skip sign-in, everyone else still needs a key', async () => {
  const h = await harness({ APM_AUTH: 'access', APM_TRUST_PROXY: '127.0.0.1' });
  try {
    const cf = { 'x-forwarded-proto': 'https', 'cf-access-jwt-assertion': 'x.y.z' };
    assert.equal((await call(h.base, '/api/stats', { headers: cf })).status, 200);
    const page = await call(h.base, '/login', { headers: cf });
    assert.equal(page.status, 303);
    assert.equal(page.headers.get('location'), '/');
    const s = await (await call(h.base, '/api/auth/session', { headers: cf })).json();
    assert.deepEqual([s.via, s.role, s.authenticated], ['access', 'admin', true]);
    const post = (headers) => call(h.base, '/api/storage/cleanup', { method: 'POST', headers });
    assert.equal((await post({ ...cf, ...same(h.base) })).status, 200);
    assert.equal((await post(cf)).status, 403, 'no Origin');
    assert.equal((await post({ ...cf, origin: 'https://evil.example' })).status, 403);
    const mgmt = await call(h.base, '/api/fleet/management', { method: 'POST', headers: { ...cf, ...same(h.base) }, body: { op: 'wake' } });
    assert.equal((await mgmt.json()).role, 'admin');

    assert.equal((await call(h.base, '/api/stats')).status, 401, 'no Access assertion');
    assert.equal((await call(h.base, '/api/stats', { headers: { ...cf, 'x-forwarded-proto': 'http' } })).status, 401);
  } finally { await h.close(); }

  const lan = await harness({ APM_AUTH: 'access', APM_TRUST_PROXY: '10.0.0.2' });
  try {
    const spoofed = { 'x-forwarded-proto': 'https', 'cf-access-jwt-assertion': 'x.y.z' };
    assert.equal((await call(lan.base, '/api/stats', { headers: spoofed })).status, 401, 'untrusted address cannot spoof the headers');
  } finally { await lan.close(); }
  await assert.rejects(harness({ APM_AUTH: 'access' }), /APM_TRUST_PROXY/);
});
