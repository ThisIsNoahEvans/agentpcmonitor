import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ANALYTICS_MAX_BYTES, fitAnalyticsPayload, scanSessions } from '../src/fleet/analytics-sources.js';

test('provider stores supply stable events, deduplicate mirrors, and exclude denied and unreadable stores', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fleet-sources-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const now = Date.parse('2026-12-07T10:00:00Z');
  const cli = path.join(root, 'cli');
  const previousCli = process.env.ANTIGRAVITY_CLI_HOME;
  process.env.ANTIGRAVITY_CLI_HOME = cli;
  t.after(() => {
    if (previousCli === undefined) delete process.env.ANTIGRAVITY_CLI_HOME;
    else process.env.ANTIGRAVITY_CLI_HOME = previousCli;
  });
  const acp = path.join(root, 'acp');
  for (const dir of [acp, cli]) {
    const logs = path.join(dir, 'brain', 'conversation', '.system_generated', 'logs');
    await mkdir(logs, { recursive: true });
    await writeFile(path.join(logs, 'transcript.jsonl'), JSON.stringify({
      step_index: 2, created_at: new Date(now).toISOString(), input_tokens: 100, output_tokens: 10, model: 'gemini',
    }));
    const db = new DatabaseSync(path.join(dir, 'conversation_summaries.db'));
    db.exec(`CREATE TABLE conversation_summaries (conversation_id, workspace_uris, parent_conversation_id);
      INSERT INTO conversation_summaries VALUES ('conversation', '["file:///repo"]', '');`);
    db.close();
  }

  const openCode = path.join(root, 'opencode');
  await mkdir(openCode);
  const openCodeDb = new DatabaseSync(path.join(openCode, 'opencode.db'));
  openCodeDb.exec(`CREATE TABLE session (id, directory);
    INSERT INTO session VALUES ('session', '/repo');
    CREATE TABLE message (id, session_id, time_created, data);`);
  openCodeDb.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run('message', 'session', now, JSON.stringify({
    role: 'assistant', modelID: 'gpt', tokens: { input: 100, output: 10, reasoning: 5 },
  }));
  openCodeDb.close();

  const cursor = path.join(root, 'cursor');
  const stores = path.join(cursor, 'projects', 'repo', 'sdk-agent-store');
  const store = path.join(stores, 'original');
  const mirror = path.join(stores, 'mirror');
  await mkdir(store, { recursive: true });
  await mkdir(mirror);
  const cursorDb = new DatabaseSync(path.join(store, 'index.db'));
  cursorDb.exec(`CREATE TABLE agents (agent_id, workspace_ref);
    INSERT INTO agents VALUES ('agent', '/repo');
    CREATE TABLE runs (run_id, agent_id, usage_json, created_at, updated_at, finished_at);`);
  cursorDb.prepare('INSERT INTO runs VALUES (?, ?, ?, ?, NULL, NULL)').run('run', 'agent', JSON.stringify({
    model: 'grok', inputTokens: 100, outputTokens: 10, cacheReadTokens: 50,
  }), new Date(now).toISOString());
  cursorDb.close();
  await copyFile(path.join(store, 'index.db'), path.join(mirror, 'index.db'));

  const accounts = [
    { driver: 'antigravity', provider: 'Antigravity', acpDir: acp },
    { driver: 'opencode', provider: 'OpenCode', dataDir: openCode },
    { driver: 'cursor', provider: 'Cursor', homeDir: cursor },
  ];
  const result = await scanSessions(accounts, now, { loadAccounts: async () => [] });
  assert.deepEqual(result.sources.map((source) => source.incomplete), [false, false, false]);
  assert.deepEqual(result.records.map(({ id, session, model, cwd, input, output }) =>
    [id, session, model, cwd, input, output]), [
    ['antigravity:conversation:2', 'conversation', 'gemini', '/repo', 100, 10],
    ['opencode:message', 'session', 'gpt', '/repo', 100, 15],
    ['cursor:run', 'agent', 'grok', '/repo', 50, 10],
  ]);

  const alias = path.join(root, 'alias');
  await symlink(cursor, alias);
  const denied = await scanSessions(accounts, now, { loadAccounts: async () => [
    { ...accounts[0], acpDir: undefined, usageAccess: 'denied' },
    { ...accounts[1], usageAccess: 'denied' },
    { ...accounts[2], homeDir: alias, usageAccess: 'denied' },
  ] });
  assert.deepEqual(denied.records.map(({ id }) => id), ['antigravity:conversation:2']);
  assert.ok(denied.sources.every((source) => source.incomplete));
  await writeFile(path.join(openCode, 'opencode.db'), 'invalid SQLite file');
  const unreadable = await scanSessions([accounts[1]], now, { loadAccounts: async () => [] });
  assert.deepEqual(unreadable.records, []);
  assert.deepEqual(unreadable.sources, [{ provider: 'OpenCode', incomplete: true }]);
});

test('transport byte budget preserves newest records and includes account and source metadata', () => {
  const payload = {
    at: 1000, truncated: false, sources: [{ provider: 'Cursor', incomplete: false }],
    accounts: [{ label: '👩‍💻'.repeat(1000) }],
    records: Array.from({ length: 4000 }, (_, id) => ({ id, model: '模型'.repeat(100) })),
  };
  const fitted = fitAnalyticsPayload(payload);
  assert.ok(Buffer.byteLength(JSON.stringify(fitted)) <= ANALYTICS_MAX_BYTES);
  assert.equal(fitted.truncated, true);
  assert.ok(fitted.records.length > 0 && fitted.records.length < payload.records.length);
  assert.deepEqual(fitted.records, payload.records.slice(0, fitted.records.length));
  assert.deepEqual(fitted.accounts, payload.accounts);
  assert.deepEqual(fitted.sources, payload.sources);
  assert.equal(fitAnalyticsPayload(fitted), fitted);
  assert.ok(Buffer.byteLength(JSON.stringify(fitAnalyticsPayload({
    ...payload, accounts: [{ label: 'x'.repeat(ANALYTICS_MAX_BYTES) }],
  }))) <= ANALYTICS_MAX_BYTES);
});
