import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collectLinks, indexLinks, mergedPR, taskOf } from '../src/fleet/analytics-attribution.js';
import { sample, summarize } from '../src/fleet/analytics.js';
import { DAY } from '../src/fleet/analytics-sources.js';

const now = Date.parse('2026-12-21T12:00:00Z');
const mergedAt = '2026-12-20T12:00:00Z';
const merged = (number, extra = {}) => ({
  host: 'github.com', repository: 'owner/repo', number, url: `https://github.com/Owner/Repo/pull/${number}`,
  linkedAt: '2026-12-19T00:00:00Z', snapshot: { state: 'merged', mergedAt }, ...extra,
});
const issue = (key, extra = {}) => ({ tracker: 'github', host: 'github.com', scope: 'Owner/Repo', key: String(key),
  displayKey: `#${key}`, ...extra });

function fixture(threads, providerThreads, legacy = []) {
  const dir = mkdtempSync(path.join(tmpdir(), 'attribution-'));
  const file = path.join(dir, 'state.sqlite');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT,
      driver TEXT, payload_json TEXT);
    CREATE TABLE projection_thread_pull_requests (thread_id TEXT, host TEXT, repository TEXT, number INTEGER,
      url TEXT, linked_at TEXT, snapshot_json TEXT)`);
  for (const t of threads) {
    db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?)').run(t.id, t.title, JSON.stringify(t.payload ?? {}));
  }
  providerThreads.forEach(([driver, threadId, nativeId, strength = 'strong'], i) => {
    db.prepare('INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)')
      .run(`pt${i}`, threadId, driver, JSON.stringify({ nativeThreadRef: { driver, nativeId, strength } }));
  });
  for (const r of legacy) {
    db.prepare('INSERT INTO projection_thread_pull_requests VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(r.threadId, r.host, r.repository, r.number, r.url, r.linkedAt, JSON.stringify(r.snapshot));
  }
  db.close();
  return { file, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function linksFor(fx, ...sessions) {
  try { return collectLinks({ file: fx.file, now, sessions: new Set(sessions) }); } finally { fx.cleanup(); }
}

test('links Claude and Codex sessions to stable T3 threads, issues and merged PRs', () => {
  const fx = fixture([
    { id: 't1', title: 'Fix sync', payload: { issues: [issue(65)], pullRequests: [merged(70)] } },
    { id: 't2', title: 'Open work', payload: { issues: [], pullRequests: [{ ...merged(71), snapshot: { state: 'open' } }] } },
  ], [['claudeAgent', 't1', 'claude-session'], ['codex', 't2', 'codex-session'], ['grok', 't1', 'grok-session']]);
  const report = linksFor(fx, 'Claude/claude-session', 'Codex/codex-session', 'Codex/unknown', 'Grok/grok-session');
  assert.equal(report.readable, true);
  assert.deepEqual(report.links.map(({ session, thread, title, task, pr }) => ({ session, thread, title, task, pr })), [
    { session: 'claude-session', thread: 't1', title: 'Fix sync', task: 'owner/repo#65', pr: 'Owner/Repo#70' },
    { session: 'codex-session', thread: 't2', title: 'Open work', task: null, pr: null },
  ]);
  assert.equal(report.links[0].mergedAt, Date.parse(mergedAt));
  assert.equal(report.unlinked, 2);
});

test('leaves ambiguous sessions, tasks and PRs unknown', () => {
  const fx = fixture([
    { id: 'multi', title: 'Many', payload: { issues: [issue(1), issue(2)], pullRequests: [merged(10), merged(11)] } },
    { id: 'same', title: 'Same issue twice', payload: { issues: [issue(5), issue(5, { scope: 'owner/repo' })], pullRequests: [merged(10), merged(10)] } },
    { id: 'a', title: 'A', payload: {} }, { id: 'b', title: 'B', payload: {} },
    { id: 'weak', title: 'Weak', payload: { issues: [issue(9)] } },
  ], [['codex', 'a', 'shared'], ['codex', 'b', 'shared'], ['codex', 'multi', 'multi'], ['codex', 'same', 'same'],
    ['codex', 'weak', 'weak', 'weak']]);
  const report = linksFor(fx, 'Codex/shared', 'Codex/multi', 'Codex/same', 'Codex/weak');
  const by = Object.fromEntries(report.links.map((link) => [link.session, link]));
  assert.equal(by.shared, undefined);
  assert.equal(report.ambiguous, 1);
  assert.equal(by.multi.thread, 'multi');
  assert.equal(by.multi.task, null);
  assert.equal(by.multi.pr, null);
  assert.deepEqual(by.multi.ambiguous, ['task', 'pr']);
  assert.equal(by.same.task, 'owner/repo#5');
  assert.equal(by.same.pr, 'Owner/Repo#10');
  assert.equal(by.weak, undefined);
  assert.equal(report.unlinked, 1);
});

test('only accepts internally consistent, past merge evidence', () => {
  assert.equal(mergedPR(merged(3), now).ref, 'Owner/Repo#3');
  for (const pr of [
    merged(3, { snapshot: { state: 'closed', mergedAt } }),
    merged(3, { snapshot: { state: 'merged' } }),
    merged(3, { snapshot: { state: 'merged', mergedAt: new Date(now + DAY).toISOString() } }),
    merged(3, { url: 'https://github.com/Owner/Repo/pull/4' }),
    merged(3, { url: 'https://github.com/Other/Repo/pull/3' }),
    merged(3, { url: 'https://evil.example/Owner/Repo/pull/3' }),
    merged(3, { url: 'http://github.com/Owner/Repo/pull/3' }),
    merged(3, { url: 'not a url' }),
    merged(0), merged(1.5), merged(3, { repository: 'no-slash' }), merged(3, { host: '' }), null,
  ]) assert.equal(mergedPR(pr, now), null, JSON.stringify(pr));
  assert.equal(taskOf({ tracker: 'github', scope: 'Owner/Repo', key: '7' }).name, 'owner/repo#7');
  assert.equal(taskOf({ tracker: 'linear', scope: 'ENG', key: 'ENG-9', displayKey: 'ENG-9' }).name, 'ENG ENG-9');
  assert.equal(taskOf({ tracker: 'github' }), null);
});

test('subagent threads inherit the work of their parent only through recorded lineage', () => {
  const lineage = (parentThreadId, relationshipToParent) => ({ lineage: { parentThreadId, relationshipToParent } });
  const fx = fixture([
    { id: 'parent', title: 'Parent', payload: { issues: [issue(65)], pullRequests: [merged(70)] } },
    { id: 'child', title: 'Child', payload: lineage('parent', 'subagent') },
    { id: 'fork', title: 'Fork', payload: lineage('parent', 'fork') },
    { id: 'loopA', title: 'A', payload: lineage('loopB', 'subagent') },
    { id: 'loopB', title: 'B', payload: lineage('loopA', 'subagent') },
  ], [['codex', 'child', 's-child'], ['codex', 'fork', 's-fork'], ['codex', 'loopA', 's-loop']]);
  const by = Object.fromEntries(linksFor(fx, 'Codex/s-child', 'Codex/s-fork', 'Codex/s-loop').links.map((l) => [l.session, l]));
  assert.equal(by['s-child'].thread, 'child');
  assert.equal(by['s-child'].task, 'owner/repo#65');
  assert.equal(by['s-child'].pr, 'Owner/Repo#70');
  assert.equal(by['s-fork'].task, null);
  assert.equal(by['s-loop'].task, null);
});

test('prefers the most recently synced PR description across payload and legacy table', () => {
  const stale = merged(70, { snapshot: { state: 'open', syncedAt: '2026-12-01T00:00:00Z' } });
  const fx = fixture([
    { id: 't1', title: 'Merged later', payload: { pullRequests: [stale] } },
    { id: 't2', title: 'Reopened', payload: { pullRequests: [merged(80, { snapshot: { state: 'merged', mergedAt, syncedAt: '2026-12-02T00:00:00Z' } })] } },
  ], [['codex', 't1', 's1'], ['codex', 't2', 's2']], [
    { threadId: 't1', host: 'github.com', repository: 'owner/repo', number: 70, url: 'https://github.com/Owner/Repo/pull/70',
      linkedAt: '2026-12-19T00:00:00Z', snapshot: { state: 'merged', mergedAt, syncedAt: '2026-12-10T00:00:00Z' } },
    { threadId: 't2', host: 'github.com', repository: 'owner/repo', number: 80, url: 'https://github.com/Owner/Repo/pull/80',
      linkedAt: '2026-12-19T00:00:00Z', snapshot: { state: 'open', syncedAt: '2026-12-15T00:00:00Z' } },
  ]);
  const by = Object.fromEntries(linksFor(fx, 'Codex/s1', 'Codex/s2').links.map((l) => [l.session, l]));
  assert.equal(by.s1.pr, 'Owner/Repo#70');
  assert.equal(by.s2.pr, null);
});

test('an unreadable state database leaves every session unknown', () => {
  const report = collectLinks({ file: '/nonexistent/state.sqlite', now, sessions: new Set(['Codex/a', 'Claude/b']) });
  assert.deepEqual(report, { links: [], truncated: false, ambiguous: 0, unlinked: 2, readable: false });
});

const event = { id: 'e', session: 's', provider: 'Codex', model: 'gpt', project: 'P', input: 10, output: 0, cacheRead: 0, cacheWrite: 0 };
const link = (over = {}) => ({ provider: 'Codex', session: 's', thread: 't1', title: 'Fix sync', task: 'owner/repo#65',
  pr: 'Owner/Repo#70', mergedAt: now - DAY / 2, ...over });
function pc(id, links, records = [{ ...event, ts: now - DAY }], extra = {}) {
  return { id, status: 'online', extensions: { analytics: { at: now, records, accounts: [], sources: [{ provider: 'Codex' }],
    attribution: { links, ambiguous: 0, unlinked: 0, truncated: false, readable: true, ...extra } } } };
}

test('fleet and machine scopes attribute from the evidence available in that scope', () => {
  const a = pc('a', [link()]);
  const b = pc('b', []);
  const report = sample({ snapshot: { pcs: [a, b] }, now });
  assert.equal(report.all.breakdowns.thread[0].name, 'Fix sync');
  assert.equal(report.all.breakdowns.thread[0].id, 't1');
  assert.equal(report.all.breakdowns.task[0].name, 'owner/repo#65');
  assert.equal(report.all.breakdowns.pr[0].name, 'Owner/Repo#70');
  assert.equal(report.byPC.a.breakdowns.pr[0].name, 'Owner/Repo#70');
  // b holds a mirrored copy of the same event but no T3 state of its own.
  assert.equal(report.byPC.b.breakdowns.task[0].name, 'Unknown');
  assert.equal(report.byPC.b.attribution.task.events, 0);
  assert.equal(report.all.attribution.task.events, 1);
  assert.equal(report.all.attribution.total.events, 1);
});

test('machines that disagree about a session leave it unknown', () => {
  const report = summarize([pc('a', [link()]), pc('b', [link({ thread: 't2' })])], now);
  assert.equal(report.breakdowns.thread[0].name, 'Unknown');
  assert.equal(report.breakdowns.task[0].name, 'Unknown');
  assert.equal(report.attribution.ambiguousSessions, 1);
  const partial = summarize([pc('a', [link()]), pc('b', [link({ task: 'owner/repo#99', pr: null, mergedAt: null })])], now);
  assert.equal(partial.breakdowns.thread[0].name, 'Fix sync');
  assert.equal(partial.breakdowns.task[0].name, 'Unknown');
  assert.equal(partial.breakdowns.pr[0].name, 'Unknown');
});

test('PR attribution stops at the verified merge time and operator mappings win', () => {
  const records = [{ ...event, id: 'before', ts: now - DAY }, { ...event, id: 'after', ts: now - 1000 }];
  const report = summarize([pc('a', [link()], records)], now);
  assert.deepEqual(report.breakdowns.pr.map((r) => [r.name, r.events]).sort(), [['Owner/Repo#70', 1], ['Unknown', 1]]);
  assert.equal(report.breakdowns.task[0].events, 2);
  const manual = summarize([pc('a', [link()], records)], now, {
    attribution: { 'Codex/s': { task: 'Issue 65', mergedPR: 'x/y#1' } },
  });
  assert.equal(manual.breakdowns.task[0].name, 'Issue 65');
  assert.equal(manual.breakdowns.pr[0].name, 'x/y#1');
  assert.equal(manual.breakdowns.thread[0].name, 'Fix sync');
});

test('identical thread titles stay separate and are told apart by id', () => {
  const records = [{ ...event, id: '1', ts: now - 1000 }, { ...event, id: '2', session: 's2', ts: now - 1000, input: 5 }];
  const report = summarize([pc('a', [link({ thread: 'aaaaaaaa-1' }), link({ session: 's2', thread: 'bbbbbbbb-2' })], records)], now);
  assert.deepEqual(report.breakdowns.thread.map((r) => r.name), ['Fix sync (aaaaaaaa)', 'Fix sync (bbbbbbbb)']);
});

test('breakdowns are capped and report omitted rows', () => {
  const records = Array.from({ length: 60 }, (_, i) => ({ ...event, id: `e${i}`, session: `s${i}`, ts: now - 1000 - i }));
  const links = records.map((r, i) => link({ session: r.session, thread: `t${i}`, title: `Thread ${i}`, task: `owner/repo#${i}` }));
  const report = summarize([pc('a', links, records)], now);
  assert.equal(report.breakdowns.thread.length, 50);
  assert.equal(report.omitted.thread, 10);
  assert.equal(report.omitted.provider, 0);
  assert.equal(report.attribution.thread.events, 60);
});

test('indexLinks ignores malformed reports', () => {
  assert.equal(indexLinks([null, 'x', [{}, { provider: 1 }, null]]).size, 0);
});

// Collector integration: runs the real collect() against an isolated T3 home so the
// scanner, project resolver, attribution lookup and transport budget all participate.
function collectIn(dir, script) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { collect } from ${JSON.stringify(new URL('../src/fleet/analytics.js', import.meta.url).href)};
    import { ANALYTICS_MAX_BYTES } from ${JSON.stringify(new URL('../src/fleet/analytics-sources.js', import.meta.url).href)};
    const out = await collect({ pc: { limits: { accounts: [] } }, now: Date.now() });
    ${script}`], { env: { ...process.env, T3CODE_HOME: dir, HOME: dir, T3_STATE_DB: '' }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function t3Home(dir, instances, threadRows) {
  mkdirSync(path.join(dir, 'userdata'), { recursive: true });
  writeFileSync(path.join(dir, 'userdata', 'settings.json'), JSON.stringify({ providerInstances: instances }));
  const db = new DatabaseSync(path.join(dir, 'userdata', 'statev2.sqlite'));
  db.exec(`CREATE TABLE projection_projects (project_id TEXT, title TEXT, workspace_root TEXT);
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, driver TEXT, payload_json TEXT)`);
  threadRows.forEach(({ id, session, title, payload }, i) => {
    db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?)').run(id, 'p', title, JSON.stringify(payload));
    db.prepare('INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)').run(`pt${i}`, id, 'claudeAgent',
      JSON.stringify({ nativeThreadRef: { driver: 'claudeAgent', nativeId: session, strength: 'strong' } }));
  });
  db.close();
}

function writeSessions(dir, sessions) {
  const projects = path.join(dir, 'claude', 'projects', 'p');
  mkdirSync(projects, { recursive: true });
  for (const [session, { from, count }] of Object.entries(sessions)) {
    const lines = Array.from({ length: count }, (_, i) => JSON.stringify({
      type: 'assistant', sessionId: session, cwd: '/work', timestamp: new Date(from + i * 1000).toISOString(),
      message: { id: `${session}-${i}`, model: 'claude-test', usage: { input_tokens: 10 + i, output_tokens: 1 } },
    }));
    writeFileSync(path.join(projects, `${session}.jsonl`), `${lines.join('\n')}\n`);
  }
}

test('collector attaches links, fits the transport budget and drops links for truncated records', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'collect-root-'));
  try {
    const start = Date.now() - 2 * DAY;
    // 'old' events are the oldest and fall outside the 4,000-record and byte budgets.
    writeSessions(root, { old: { from: start, count: 2500 }, recent: { from: start + 3 * 3_600_000, count: 3000 } });
    t3Home(root, { claudeAgent: { driver: 'claudeAgent', config: { homePath: path.join(root, 'claude') } } }, [
      { id: 'thread-old', session: 'old', title: 'Old work', payload: { issues: [issue(1)] } },
      { id: 'thread-recent', session: 'recent', title: 'Recent work', payload: { issues: [issue(2)], pullRequests: [merged(3)] } },
    ]);
    const { out, bytes, max } = collectIn(root, 'console.log(JSON.stringify({ out, bytes: Buffer.byteLength(JSON.stringify(out)), max: ANALYTICS_MAX_BYTES }));');
    assert.ok(bytes <= max, `payload ${bytes} exceeds ${max}`);
    assert.equal(out.truncated, true);
    const sessions = new Set(out.records.map((r) => r.session));
    assert.ok(sessions.has('recent'));
    assert.equal(sessions.has('old'), false);
    assert.deepEqual(out.attribution.links.map((l) => [l.session, l.thread, l.task, l.pr]),
      [['recent', 'thread-recent', 'owner/repo#2', 'Owner/Repo#3']]);
    assert.equal(out.attribution.readable, true);
    const report = summarize([{ id: 'a', status: 'online', extensions: { analytics: { ...out, at: Date.now() } } }], Date.now());
    assert.equal(report.breakdowns.thread[0].name, 'Recent work');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('collector blocks log stores shared with a denied provider instance and leaves sessions unknown', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'collect-denied-'));
  try {
    const shared = path.join(root, 'claude');
    writeSessions(root, { shared: { from: Date.now() - 3_600_000, count: 5 } });
    t3Home(root, {
      claudeAgent: { driver: 'claudeAgent', config: { homePath: shared } },
      claude_2: { driver: 'claudeAgent', usageAccess: 'denied', config: { homePath: shared } },
    }, [{ id: 'thread-shared', session: 'shared', title: 'Shared', payload: { issues: [issue(2)] } }]);
    const out = collectIn(root, 'console.log(JSON.stringify(out));');
    assert.deepEqual(out.records, []);
    assert.equal(out.sources.some((source) => source.provider === 'Claude' && source.incomplete), true);
    assert.deepEqual(out.attribution.links, []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
