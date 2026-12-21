import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseT3Usage, pollAccount } from '../src/collectors/limits.js';
import { evaluateConditions } from '../src/notify/rules.js';
import { isLimitErr, limitErrLabel } from '../src/public/fmt.js';

const now = Date.parse('2026-12-14T23:40:00Z');
const acc = {
  id: 'antigravity',
  provider: 'Antigravity',
  label: 'Antigravity',
  color: '#4285f4',
  kind: 'antigravity',
  binaryPath: '/nonexistent/agy',
  usageHome: '/nonexistent/usage-home',
};
const win = (id, kind, usedPercent) => ({ id, kind, usedPercent, resetsAt: `${id}-reset` });
const cache = (windows, extra = {}) => ({ usageLimits: { checkedAt: '2026-12-14T23:38:00Z', windows }, ...extra });

async function withCacheDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'apm-limits-t3-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function writeCache(dir, id, payload) {
  await fs.writeFile(path.join(dir, `${id}.json`), JSON.stringify(payload));
}

function authConditionFor(account) {
  const conds = evaluateConditions({
    system: { cpu: { usagePct: 10, loadAvg: [1, 1, 1] }, memory: { usedPct: 30, swapPct: 0, available: 2e10 } },
    hardware: { gpu: { available: false }, sensors: [] },
    t3: { service: { active: true, state: 'active' } },
    storage: { filesystems: [] },
    limits: { accounts: [account] },
    runners: { runners: [] },
    docker: { available: true, problems: [] },
  });
  return conds.find((c) => c.key === `limit-auth:${account.id}`);
}

test('Antigravity limits use the Gemini windows from the T3 cache', () => {
  const m = parseT3Usage(cache([
    win('3p-5h', 'session', 100), win('3p-weekly', 'weekly', 50),
    win('gemini-5h', 'session', 1.03), win('gemini-weekly', 'weekly', 95.1),
  ]), acc, now);
  assert.deepEqual(
    [m.plan, m.sessionUsedPct, m.sessionResetsAt, m.weeklyUsedPct, m.weeklyResetsAt, m.limitReached],
    ['Gemini', 1, 'gemini-5h-reset', 95, 'gemini-weekly-reset', false],
  );
});

test('Antigravity accounts may only have a weekly window', () => {
  const m = parseT3Usage(cache([win('gemini-weekly', 'weekly', 0)]), acc, now);
  assert.deepEqual([m.sessionUsedPct, m.weeklyUsedPct], [null, 0]);
});

test('a stale, signed-out or Gemini-less cache is ignored', () => {
  const windows = [win('gemini-weekly', 'weekly', 0)];
  assert.equal(parseT3Usage(cache(windows), acc, now + 20 * 60 * 1000), null);
  assert.equal(parseT3Usage(cache(windows, { auth: { status: 'unauthenticated' } }), acc, now), null);
  assert.equal(parseT3Usage(cache([win('3p-weekly', 'weekly', 50)]), acc, now), null);
});

test('stale T3 cache for a signed-in Antigravity account keeps cached usage without a sign-in error', async () => {
  await withCacheDir(async (cacheDir) => {
    const state = new Map();
    const backoffMap = new Map();
    const windows = [win('gemini-5h', 'session', 12), win('gemini-weekly', 'weekly', 40)];
    await writeCache(cacheDir, acc.id, cache(windows, { auth: { status: 'authenticated' } }));

    // Initial fresh poll populates good state.
    await pollAccount(acc, { state, backoffMap, cacheDir, now: () => now });
    const fresh = state.get(acc.id);
    assert.equal(fresh.status, 'ok');
    assert.equal(fresh.stale, false);
    assert.equal(fresh.note, null);
    assert.equal(fresh.sessionUsedPct, 12);
    assert.equal(fresh.weeklyUsedPct, 40);

    // 30 minutes later T3 Code is stopped so the cache is stale, but the account is still signed in.
    await pollAccount(acc, { state, backoffMap, cacheDir, now: () => now + 30 * 60 * 1000 });
    const stale = state.get(acc.id);
    assert.equal(stale.status, 'ok');
    assert.equal(stale.stale, true);
    assert.equal(stale.updatedAt, now);
    assert.equal(stale.sessionUsedPct, 12);
    assert.equal(stale.weeklyUsedPct, 40);
    assert.equal(stale.note, 'No recent usage from T3 Code yet');
    assert.equal(isLimitErr(stale), false);
    assert.notEqual(limitErrLabel(stale), 'Sign-in');
    assert.equal(authConditionFor(stale).raise, false);
  });
});

test('stale or missing T3 cache without prior state reports no recent usage rather than a sign-in error', async () => {
  await withCacheDir(async (cacheDir) => {
    const state = new Map();
    const backoffMap = new Map();
    const windows = [win('gemini-5h', 'session', 12), win('gemini-weekly', 'weekly', 40)];
    await writeCache(cacheDir, acc.id, cache(windows, { auth: { status: 'authenticated' } }));

    await pollAccount(acc, { state, backoffMap, cacheDir, now: () => now + 30 * 60 * 1000 });
    const entry = state.get(acc.id);
    assert.equal(entry.stale, true);
    assert.equal(entry.updatedAt, null);
    assert.equal(entry.note, 'No recent usage from T3 Code yet');
    assert.notEqual(limitErrLabel(entry), 'Sign-in');
    assert.equal(authConditionFor(entry).raise, false);

    // Missing cache file behaves the same way and never emits a sign-in error.
    const emptyState = new Map();
    await pollAccount(
      { ...acc, id: 'antigravity_missing' },
      { state: emptyState, backoffMap: new Map(), cacheDir, now: () => now },
    );
    const missing = emptyState.get('antigravity_missing');
    assert.equal(missing.note, 'No recent usage from T3 Code yet');
    assert.notEqual(limitErrLabel(missing), 'Sign-in');
    assert.equal(authConditionFor(missing).raise, false);
  });
});

test('genuinely signed-out Antigravity account reports a sign-in error even with stale cache or prior state', async () => {
  await withCacheDir(async (cacheDir) => {
    const state = new Map();
    const backoffMap = new Map();
    const windows = [win('gemini-5h', 'session', 15), win('gemini-weekly', 'weekly', 55)];

    // Start signed in so prior good state exists.
    await writeCache(cacheDir, acc.id, cache(windows, { auth: { status: 'authenticated' } }));
    await pollAccount(acc, { state, backoffMap, cacheDir, now: () => now });
    assert.equal(state.get(acc.id).status, 'ok');

    // Account signs out (even if usageLimits is stale or missing).
    await writeCache(cacheDir, acc.id, { auth: { status: 'unauthenticated' }, usageLimits: null });
    await pollAccount(acc, { state, backoffMap, cacheDir, now: () => now + 30 * 60 * 1000 });
    const signedOut = state.get(acc.id);
    assert.equal(signedOut.status, 'error');
    assert.equal(signedOut.stale, true);
    assert.equal(signedOut.updatedAt, null);
    assert.equal(signedOut.sessionUsedPct, null);
    assert.equal(signedOut.weeklyUsedPct, null);
    assert.match(signedOut.note, /signing in/i);
    assert.equal(isLimitErr(signedOut), true);
    assert.equal(limitErrLabel(signedOut), 'Sign-in');
    assert.equal(authConditionFor(signedOut).raise, true);

    // Cold-start signed-out account with stale usageLimits also reports a sign-in error.
    const coldState = new Map();
    await writeCache(cacheDir, acc.id, cache(windows, { auth: { status: 'unauthenticated' } }));
    await pollAccount(acc, { state: coldState, backoffMap: new Map(), cacheDir, now: () => now + 30 * 60 * 1000 });
    const coldSignedOut = coldState.get(acc.id);
    assert.equal(coldSignedOut.status, 'error');
    assert.equal(isLimitErr(coldSignedOut), true);
    assert.equal(limitErrLabel(coldSignedOut), 'Sign-in');
    assert.equal(authConditionFor(coldSignedOut).raise, true);

    // Signing back in clears the error on the next fresh cache poll.
    const later = now + 45 * 60 * 1000;
    await writeCache(cacheDir, acc.id, {
      auth: { status: 'authenticated' },
      usageLimits: { checkedAt: new Date(later - 60_000).toISOString(), windows },
    });
    await pollAccount(acc, { state, backoffMap, cacheDir, now: () => later });
    const recovered = state.get(acc.id);
    assert.equal(recovered.status, 'ok');
    assert.equal(recovered.stale, false);
    assert.equal(recovered.note, null);
    assert.equal(recovered.sessionUsedPct, 15);
    assert.equal(authConditionFor(recovered).raise, false);
  });
});
