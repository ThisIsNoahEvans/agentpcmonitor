import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluateOrphan, mapCwdToWorktree, parseListeningSockets, readLiveThreadPaths } from '../src/collectors/worktrees.js';

const ROOT = '/home/u/.t3/worktrees';

test('mapCwdToWorktree maps cwd and subdirs to project/name', () => {
  assert.deepEqual(mapCwdToWorktree(`${ROOT}/app/issue-1/src/x`, ROOT), { project: 'app', name: 'issue-1', key: 'app/issue-1' });
  assert.equal(mapCwdToWorktree(`${ROOT}/app/issue-1`, ROOT)?.key, 'app/issue-1');
});

test('mapCwdToWorktree rejects paths outside a worktree', () => {
  assert.equal(mapCwdToWorktree(`${ROOT}/app`, ROOT), null);
  assert.equal(mapCwdToWorktree(ROOT, ROOT), null);
  assert.equal(mapCwdToWorktree('/home/u/.t3/worktrees-evil/a/b', ROOT), null);
  assert.equal(mapCwdToWorktree('/home/u/code', ROOT), null);
  assert.equal(mapCwdToWorktree('', ROOT), null);
});

test('evaluateOrphan: active worktrees are never orphans', () => {
  const r = evaluateOrphan({ active: true, branchMerged: true, ageDays: 99, clean: true, unpushed: 0 });
  assert.equal(r.orphan, false);
  assert.equal(r.safeToRemove, false);
});

test('evaluateOrphan: merged, clean, pushed is safe to remove', () => {
  const r = evaluateOrphan({ active: false, branchMerged: true, ageDays: 1, clean: true, unpushed: 0 });
  assert.equal(r.orphan, true);
  assert.equal(r.safeToRemove, true);
  assert.match(r.reasons[0], /merged/);
});

test('evaluateOrphan: stale with unpushed or dirty is not safe', () => {
  const stale = evaluateOrphan({ active: false, ageDays: 30, clean: true, unpushed: 2 }, { staleDays: 14 });
  assert.equal(stale.orphan, true);
  assert.equal(stale.safeToRemove, false);
  assert.match(stale.hint, /2 unpushed commits/);
  const dirty = evaluateOrphan({ active: false, ageDays: 30, clean: false, unpushed: 0 });
  assert.equal(dirty.safeToRemove, false);
  assert.match(dirty.hint, /uncommitted/);
});

test('evaluateOrphan: recent unmerged inactive worktree is not an orphan; unknown git state is unsafe', () => {
  assert.equal(evaluateOrphan({ active: false, ageDays: 2, clean: true, unpushed: 0 }).orphan, false);
  const r = evaluateOrphan({ active: false, ageDays: 40, clean: null, unpushed: null });
  assert.equal(r.orphan, true);
  assert.equal(r.safeToRemove, false);
});

test('parseListeningSockets keeps only LISTEN sockets', () => {
  const text = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:0CCB 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12345 1 0 100 0 0 10 0
   1: 0100007F:D000 0100007F:0CCB 01 00000000:00000000 00:00000000 00000000  1000        0 999 1 0 100 0 0 10 0`;
  assert.deepEqual(parseListeningSockets(text), [{ port: 3275, inode: '12345' }]);
});

test('thread state protects live worktrees and identifies missing threads', () => {
  const base = { active: false, clean: true, unpushed: 0 };
  assert.equal(evaluateOrphan({ ...base, liveThread: true, ageDays: 90 }).orphan, false);
  assert.deepEqual(evaluateOrphan({ ...base, liveThread: false }).reasons, ['no matching live T3 thread']);
  assert.equal(evaluateOrphan({ ...base, liveThread: null }).orphan, false);
  assert.equal(evaluateOrphan({ ...base, liveThread: false, active: true }).safeToRemove, false);
});

test('thread inventory excludes archived and deleted threads and fails closed', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'worktree-threads-'));
  try {
    const dbPath = path.join(dir, 'state.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE orchestration_v2_projection_threads (payload_json TEXT, archived_at TEXT, deleted_at TEXT)');
    const insert = db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?)');
    for (const [name, archived, deleted] of [['live', null, null], ['archived', 'date', null], ['deleted', null, 'date'], ['shared', 'date', null], ['shared', null, null]]) {
      insert.run(JSON.stringify({ worktreePath: `/trees/${name}` }), archived, deleted);
    }
    db.close();
    assert.deepEqual(await readLiveThreadPaths(dbPath), new Set(['/trees/live', '/trees/shared']));
    assert.equal(await readLiveThreadPaths(path.join(dir, 'missing.sqlite')), null);
    const bad = new DatabaseSync(dbPath);
    bad.exec('DROP TABLE orchestration_v2_projection_threads');
    bad.close();
    assert.equal(await readLiveThreadPaths(dbPath), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
