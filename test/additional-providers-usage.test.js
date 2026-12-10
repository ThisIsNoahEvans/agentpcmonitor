import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import {
  loadAntigravityWorkspaces,
  parseAntigravityFile,
  parseAntigravityFrom,
  parseCursorDb,
  parseOpenCodeDb,
} from '../src/collectors/usage.js';
import { budgetConditions, buildResolver, summarizeUsage } from '../src/collectors/usageCore.js';

async function withTmpDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'apm-providers-usage-'));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test('Antigravity workspaces resolve file URIs and subagent parent fallback', async () => {
  await withTmpDir(async (dir) => {
    const dbPath = path.join(dir, 'conversation_summaries.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        workspace_uris TEXT NOT NULL,
        parent_conversation_id TEXT NOT NULL DEFAULT ''
      );
    `);
    const ins = db.prepare('INSERT INTO conversation_summaries (conversation_id, workspace_uris, parent_conversation_id) VALUES (?, ?, ?)');
    ins.run('parent-1', JSON.stringify(['file:///code/my%20app']), '');
    ins.run('child-1', '[]', 'parent-1');
    ins.run('child-own', JSON.stringify(['file:///code/other']), 'parent-1');
    ins.run('bad-uri', 'not-json', '');
    db.close();

    const ws = loadAntigravityWorkspaces(dbPath);
    assert.equal(ws.get('parent-1'), '/code/my app');
    assert.equal(ws.get('child-1'), '/code/my app');
    assert.equal(ws.get('child-own'), '/code/other');
    assert.equal(ws.has('bad-uri'), false);
  });
});

test('Antigravity transcripts parse per-step calls, deduplicate step_index, and resume incrementally', async () => {
  await withTmpDir(async (dir) => {
    const file = path.join(dir, 'transcript.jsonl');
    const lines = [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-07T10:00:00Z', content: 'hi' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-07T10:01:00Z', input_tokens: 2000, cache_read_tokens: 0, output_tokens: 300 },
      // Repeated step_index overwrites instead of double-counting
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-07T10:01:02Z', input_tokens: 2000, cache_read_tokens: 0, output_tokens: 350 },
      // Invalid negative entry ignored
      { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-07T10:02:00Z', input_tokens: -5, cache_read_tokens: 0, output_tokens: 10 },
    ];
    await writeFile(file, `${lines.map(JSON.stringify).join('\n')}\n`);

    const first = await parseAntigravityFrom(file, new Map(), 0, { convId: 'conv-1', cwd: '/code/alpha' });
    // Append a second planner response and a checkpoint compaction call
    const more = [
      { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-07T10:05:00Z', input_tokens: 400, cache_read_tokens: 1800, output_tokens: 100 },
      { step_index: 8, source: 'SYSTEM', type: 'CHECKPOINT', status: 'DONE', created_at: '2026-12-07T10:10:00Z', input_tokens: 500, cache_read_tokens: 2200, output_tokens: 250 },
    ];
    await appendFile(file, `${more.map(JSON.stringify).join('\n')}\n`);

    const inc = await parseAntigravityFrom(file, first.byId, first.offset, { convId: 'conv-1', cwd: '/code/alpha' });
    const full = await parseAntigravityFile(file, { convId: 'conv-1', cwd: '/code/alpha' });
    assert.deepEqual([...inc.byId], [...full]);
    assert.equal(full.size, 3);
    assert.equal(full.get('antigravity:conv-1:1').output, 350);

    const resolve = buildResolver([{ id: 'p1', title: 'Alpha' }], [{ projectId: 'p1', path: '/code/alpha' }]);
    const usage = summarizeUsage([...full.values()], resolve, { now: Date.parse('2026-12-07T15:00:00Z') });
    // Used tokens = (2000+350) + (400+100) + (500+250) = 3600; cacheRead = 1800 + 2200 = 4000
    assert.equal(usage.projects[0].today.tokens, 3600);
    assert.equal(usage.projects[0].today.cacheRead, 4000);
    assert.equal(budgetConditions(usage, { daily: 3600 })[0].raise, true);
  });
});

test('OpenCode SQLite reader attributes assistant messages including reasoning and child sessions without double counting', async () => {
  await withTmpDir(async (dir) => {
    const dbPath = path.join(dir, 'opencode.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE session (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        directory TEXT NOT NULL
      );
      CREATE TABLE message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        data TEXT NOT NULL
      );
    `);
    const insSess = db.prepare('INSERT INTO session (id, parent_id, directory) VALUES (?, ?, ?)');
    insSess.run('ses-parent', null, '/code/alpha');
    insSess.run('ses-child', 'ses-parent', '/code/alpha');

    const dayToday = Date.parse('2026-12-07T12:00:00Z');
    const dayPrev = Date.parse('2026-12-06T12:00:00Z');
    const dayOld = Date.parse('2026-10-01T12:00:00Z');
    const insMsg = db.prepare('INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)');
    // User message (ignored)
    insMsg.run('m-user', 'ses-parent', dayToday, JSON.stringify({ role: 'user', time: { created: dayToday } }));
    // Assistant message with reasoning + cache read + cache write
    insMsg.run('m-1', 'ses-parent', dayToday, JSON.stringify({
      role: 'assistant',
      tokens: { total: 1170, input: 1000, output: 40, reasoning: 10, cache: { read: 100, write: 20 } },
      path: { cwd: '/code/alpha/sub' },
      time: { created: dayToday, completed: dayToday + 5000 },
    }));
    // Child subagent message falling back to session.directory
    insMsg.run('m-child', 'ses-child', dayPrev, JSON.stringify({
      role: 'assistant',
      tokens: { total: 550, input: 500, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: dayPrev },
    }));
    // Zero-token message (skipped)
    insMsg.run('m-zero', 'ses-parent', dayToday, JSON.stringify({
      role: 'assistant',
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    }));
    // Old message outside sinceMs window (skipped)
    insMsg.run('m-old', 'ses-parent', dayOld, JSON.stringify({
      role: 'assistant',
      tokens: { input: 9999, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
    }));
    db.close();

    const since = Date.parse('2026-11-10T00:00:00Z');
    const records = parseOpenCodeDb(dbPath, since);
    assert.equal(records.size, 2);
    assert.deepEqual(records.get('opencode:m-1'), {
      ts: dayToday + 5000,
      cwd: '/code/alpha/sub',
      input: 1000,
      output: 50,
      cacheRead: 100,
      cacheWrite: 20,
    });
    assert.equal(records.get('opencode:m-child').cwd, '/code/alpha');

    const resolve = buildResolver([{ id: 'p1', title: 'Alpha' }], [{ projectId: 'p1', path: '/code/alpha' }]);
    const usage = summarizeUsage([...records.values()], resolve, { now: Date.parse('2026-12-07T15:00:00Z') });
    // Today: 1000 + 50 + 20 = 1070; Week: 1070 + 550 = 1620
    assert.equal(usage.projects[0].today.tokens, 1070);
    assert.equal(usage.projects[0].today.cacheRead, 100);
    assert.equal(usage.projects[0].week.tokens, 1620);
    assert.equal(budgetConditions(usage, { daily: 1000 })[0].raise, true);
  });
});

test('Cursor SDK index.db reader parses per-run usage, subtracts cached input, and ignores errored runs', async () => {
  await withTmpDir(async (dir) => {
    const dbPath = path.join(dir, 'index.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE agents (
        agent_id TEXT PRIMARY KEY,
        workspace_ref TEXT NOT NULL
      );
      CREATE TABLE runs (
        run_id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        usage_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT
      );
    `);
    db.prepare('INSERT INTO agents (agent_id, workspace_ref) VALUES (?, ?)').run('ag-1', '/wt/beta/feat');
    const insRun = db.prepare('INSERT INTO runs (run_id, agent_id, usage_json, created_at, updated_at, finished_at) VALUES (?, ?, ?, ?, ?, ?)');
    // Run 1 (Grok style: inputTokens includes cacheReadTokens; outputTokens includes reasoningTokens)
    insRun.run('run-1', 'ag-1', JSON.stringify({
      inputTokens: 1000, outputTokens: 200, cacheReadTokens: 700, cacheWriteTokens: 0, totalTokens: 1200, reasoningTokens: 80,
    }), '2026-12-07T10:00:00Z', '2026-12-07T10:01:00Z', '2026-12-07T10:01:00Z');
    // Run 2 (smaller second turn — verifies per-run, not cumulative; also tests cacheWrite included in inputTokens)
    insRun.run('run-2', 'ag-1', JSON.stringify({
      inputTokens: 500, outputTokens: 50, cacheReadTokens: 300, cacheWriteTokens: 100, totalTokens: 550, reasoningTokens: 20,
    }), '2026-12-07T11:00:00Z', '2026-12-07T11:01:00Z', '2026-12-07T11:01:00Z');
    // Run 3 (separate uncached inputTokens convention: input + output + cacheRead + cacheWrite === total)
    insRun.run('run-3', 'ag-1', JSON.stringify({
      inputTokens: 150, outputTokens: 50, cacheReadTokens: 400, cacheWriteTokens: 50, totalTokens: 650,
    }), '2026-12-06T11:00:00Z', '2026-12-06T11:01:00Z', '2026-12-06T11:01:00Z');
    // Errored run without usage_json (ignored)
    insRun.run('run-err', 'ag-1', null, '2026-12-07T12:00:00Z', '2026-12-07T12:00:05Z', null);
    db.close();

    const records = parseCursorDb(dbPath, Date.parse('2026-11-10T00:00:00Z'));
    assert.equal(records.size, 3);
    assert.deepEqual(records.get('cursor:run-1'), {
      ts: Date.parse('2026-12-07T10:01:00Z'),
      cwd: '/wt/beta/feat',
      input: 300,
      output: 200,
      cacheRead: 700,
      cacheWrite: 0,
    });
    assert.deepEqual(records.get('cursor:run-2'), {
      ts: Date.parse('2026-12-07T11:01:00Z'),
      cwd: '/wt/beta/feat',
      input: 100,
      output: 50,
      cacheRead: 300,
      cacheWrite: 100,
    });
    assert.deepEqual(records.get('cursor:run-3'), {
      ts: Date.parse('2026-12-06T11:01:00Z'),
      cwd: '/wt/beta/feat',
      input: 150,
      output: 50,
      cacheRead: 400,
      cacheWrite: 50,
    });

    const resolve = buildResolver([{ id: 'p2', title: 'Beta' }], [{ projectId: 'p2', path: '/wt/beta/feat' }]);
    const usage = summarizeUsage([...records.values()], resolve, { now: Date.parse('2026-12-07T15:00:00Z') });
    // Today: run-1 (300+200) + run-2 (100+50+100) = 750; Week: 750 + run-3 (150+50+50) = 1000
    assert.equal(usage.projects[0].today.tokens, 750);
    assert.equal(usage.projects[0].today.cacheRead, 1000);
    assert.equal(usage.projects[0].week.tokens, 1000);
    assert.equal(budgetConditions(usage, { projectDaily: { beta: { title: 'Beta', tokens: 700 } } })[0].raise, true);
  });
});
