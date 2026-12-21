import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import * as agents from '../src/fleet/agents.js';

const NOW = Date.parse('2026-03-02T09:00:00Z');
const iso = (ms) => new Date(ms).toISOString();

async function tmp() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'apm-agents-'));
}

// A minimal copy of the T3 tables this module reads, filled with fixture rows.
function makeDb(file) {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE projection_projects (project_id TEXT, title TEXT);
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, title TEXT, deleted_at TEXT, payload_json TEXT, updated_at TEXT);
    CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, thread_id TEXT, status TEXT, requested_at TEXT, completed_at TEXT);
    CREATE TABLE orchestration_v2_projection_runtime_requests (runtime_request_id TEXT, thread_id TEXT, kind TEXT, status TEXT, created_at TEXT, resolved_at TEXT);
  `);
  db.prepare('INSERT INTO projection_projects VALUES (?, ?)').run('p1', 'Studio');
  const thread = db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?)');
  thread.run('t1', 'p1', 'Refactor the parser', null, '{}', iso(NOW));
  thread.run('t2', 'p1', 'Subagent work', null, '{"lineage":{"parentThreadId":"t1"}}', iso(NOW));
  thread.run('t3', 'p1', 'Deleted', iso(NOW), '{}', iso(NOW));
  const run = db.prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?)');
  run.run('r1', 't1', 'completed', iso(NOW - 600_000), iso(NOW - 60_000));
  run.run('r2', 't1', 'failed', iso(NOW - 300_000), iso(NOW - 120_000));
  run.run('r3', 't2', 'completed', iso(NOW - 600_000), iso(NOW - 90_000)); // a subagent
  run.run('r4', 't3', 'completed', iso(NOW - 600_000), iso(NOW - 90_000)); // deleted thread
  run.run('r5', 't1', 'completed', iso(NOW - 3 * 86_400_000), iso(NOW - 3 * 86_400_000 + 60_000)); // too old
  run.run('r6', 't1', 'running', iso(NOW - 60_000), null);
  const req = db.prepare('INSERT INTO orchestration_v2_projection_runtime_requests VALUES (?, ?, ?, ?, ?, ?)');
  req.run('q1', 't1', 'user_input', 'pending', iso(NOW - 30_000), null);
  req.run('q2', 't2', 'command_approval', 'pending', iso(NOW - 20_000), null);
  req.run('q3', 't1', 'user_input', 'resolved', iso(NOW - 40_000), iso(NOW - 35_000));
  db.close();
}

async function withEnv(vars, fn) {
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  for (const [k, v] of Object.entries(vars)) if (v === undefined) delete process.env[k];
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await agents.reset();
  }
}

test('collect reads recent runs and pending requests from T3 read-only', async () => {
  const dir = await tmp();
  try {
    const file = path.join(dir, 'statev2.sqlite');
    makeDb(file);
    await fs.writeFile(path.join(dir, 'environment-id'), 'env-1\n');
    await withEnv({ T3_STATE_DB: file, APM_T3_WEB_URL: 'https://t3.example' }, async () => {
      const out = await agents.collect({ now: NOW });
      assert.equal(out.v, 1);
      assert.equal(out.t3.available, true);
      assert.equal(out.platform, process.platform);
      assert.deepEqual(out.runs.map((r) => r.id).sort(), ['r1', 'r2'], 'top-level, recent, finished, not deleted');
      const failed = out.runs.find((r) => r.id === 'r2');
      assert.equal(failed.status, 'failed');
      assert.equal(failed.title, 'Refactor the parser');
      assert.equal(failed.project, 'Studio');
      assert.equal(failed.endedAt, NOW - 120_000);
      assert.equal(failed.url, 'https://t3.example/threads/env-1/t1');
      assert.deepEqual(out.requests.map((r) => [r.id, r.kind]).sort(), [['q1', 'user_input'], ['q2', 'command_approval']]);
      assert.equal(JSON.parse(JSON.stringify(out)).requests.length, 2, 'plain JSON');
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('collect leaves links null unless this machine has a web origin and an environment id', async () => {
  const dir = await tmp();
  try {
    const file = path.join(dir, 'statev2.sqlite');
    makeDb(file);
    await withEnv({ T3_STATE_DB: file, APM_T3_WEB_URL: 'https://t3.example' }, async () => {
      assert.ok((await agents.collect({ now: NOW })).runs.every((r) => r.url === null), 'no environment id');
    });
    await fs.writeFile(path.join(dir, 'environment-id'), 'env-1');
    await withEnv({ T3_STATE_DB: file, APM_T3_WEB_URL: 'https://user:pw@t3.example' }, async () => {
      assert.ok((await agents.collect({ now: NOW })).runs.every((r) => r.url === null), 'credentials in the origin are refused');
    });
    await withEnv({ T3_STATE_DB: file, APM_T3_WEB_URL: undefined }, async () => {
      assert.ok((await agents.collect({ now: NOW })).runs.every((r) => r.url === null));
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('collect caches between polls so a hot loop does not reopen the database', async () => {
  const dir = await tmp();
  try {
    const file = path.join(dir, 'statev2.sqlite');
    makeDb(file);
    await withEnv({ T3_STATE_DB: file }, async () => {
      const first = await agents.collect({ now: NOW });
      const again = await agents.collect({ now: NOW + 5_000 });
      assert.equal(again, first);
      const later = await agents.collect({ now: NOW + 20_000 });
      assert.notEqual(later, first);
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('collect reports a missing or incompatible database as unavailable, never throws', async () => {
  const dir = await tmp();
  try {
    await withEnv({ T3_STATE_DB: path.join(dir, 'nope.sqlite') }, async () => {
      const out = await agents.collect({ now: NOW });
      assert.equal(out.t3.available, false);
      assert.match(out.t3.reason, /not found/);
      assert.deepEqual(out.runs, []);
    });
    const bad = path.join(dir, 'other.sqlite');
    const db = new DatabaseSync(bad);
    db.exec('CREATE TABLE unrelated (x)');
    db.close();
    await withEnv({ T3_STATE_DB: bad }, async () => {
      const out = await agents.collect({ now: NOW });
      assert.equal(out.t3.available, false);
      assert.match(out.t3.reason, /unreadable/);
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('collect never writes to the T3 database', async () => {
  const dir = await tmp();
  try {
    const file = path.join(dir, 'statev2.sqlite');
    makeDb(file);
    const before = await fs.readFile(file);
    await withEnv({ T3_STATE_DB: file }, () => agents.collect({ now: NOW }));
    assert.deepEqual(await fs.readFile(file), before);
    assert.deepEqual((await fs.readdir(dir)).sort(), ['statev2.sqlite']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('the module exposes collect, sample and action, and nothing a companion could be told to run', () => {
  assert.equal(typeof agents.collect, 'function');
  assert.equal(typeof agents.sample, 'function');
  assert.equal(typeof agents.action, 'function');
  assert.equal(agents.execute, undefined);
});

test('sample returns the view, persists state, and action works afterwards', async () => {
  const dir = await tmp();
  const sent = [];
  try {
    await agents.reset();
    assert.equal((await agents.action({ body: { op: 'state' }, role: 'admin' })).ok, false, 'not ready before the first sample');
    const snapshot = { pcs: [{ id: 'local', hostname: 'Host', status: 'online', threads: [] }] };
    assert.equal(await agents.sample({ snapshot, now: NOW }), null, 'no data directory, no state');
    const view = await agents.sample({ snapshot, now: NOW, dataDir: dir, notify: async (m) => { sent.push(m); } });
    assert.equal(view.machines[0].id, 'local');
    assert.equal(JSON.parse(JSON.stringify(view)).v, 1, 'plain JSON, safe for the SSE delta');

    const denied = await agents.action({ body: { op: 'snooze', target: 'all', until: '1h' }, role: 'viewer', now: NOW });
    assert.equal(denied.ok, false);
    const ok = await agents.action({ body: { op: 'snooze', target: 'all', until: '1h' }, role: 'admin', now: NOW });
    assert.equal(ok.ok, true);
    const saved = JSON.parse(await fs.readFile(path.join(dir, 'fleet-agents.json'), 'utf8'));
    assert.ok(saved.settings.snoozes.all > NOW);
    assert.deepEqual(sent, []);
  } finally {
    await agents.reset();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('sample output is stable between ticks when nothing changed, so SSE deltas stay quiet', async () => {
  const dir = await tmp();
  try {
    await agents.reset();
    const snapshot = { pcs: [{ id: 'p', hostname: 'P', status: 'online', threads: [{ id: 't', title: 'T', state: 'waiting', updatedAt: NOW }] }] };
    await agents.sample({ snapshot, now: NOW, dataDir: dir });
    const a = JSON.stringify(await agents.sample({ snapshot, now: NOW + 2_000, dataDir: dir }));
    const b = JSON.stringify(await agents.sample({ snapshot, now: NOW + 4_000, dataDir: dir }));
    assert.equal(a, b);
  } finally {
    await agents.reset();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('the host notifier folds fleet lines into its daily digest', async () => {
  const { registerFleetDigest, fleetDigestLines, registerLegacyDigest, legacyDigestEnabled } = await import('../src/notify/fleetBridge.js');
  registerFleetDigest(() => ['Disconnected: PC q']);
  assert.deepEqual(fleetDigestLines(NOW), ['Disconnected: PC q']);
  registerFleetDigest(() => { throw new Error('boom'); });
  assert.deepEqual(fleetDigestLines(NOW), [], 'a failing fleet module never breaks the digest');
  registerFleetDigest(null);
  assert.equal(legacyDigestEnabled(), false);
  registerLegacyDigest(() => true);
  assert.equal(legacyDigestEnabled(), true);
  registerLegacyDigest(null);
});

test('rapid samples leave nothing writing once reset returns, so the data directory can be removed', async () => {
  const dir = await tmp();
  try {
    await agents.reset();
    const snapshot = { pcs: [{ id: 'p', hostname: 'P', status: 'online', threads: [] }] };
    for (let i = 0; i < 20; i++) {
      await agents.sample({ snapshot: { pcs: [{ ...snapshot.pcs[0], seen: NOW + i }] }, now: NOW + i * 11_000, dataDir: dir });
      await agents.action({ body: { op: 'snooze', target: 'all', until: '1h' }, role: 'admin', now: NOW + i * 11_000 });
    }
    await agents.reset();
    await fs.rm(dir, { recursive: true }); // throws ENOTEMPTY if a write was still in flight
  } finally {
    await agents.reset();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
