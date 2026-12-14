import test from 'node:test';
import assert from 'node:assert/strict';
import { parseT3Usage } from '../src/collectors/limits.js';

const now = Date.parse('2026-12-14T23:40:00Z');
const acc = { id: 'antigravity', kind: 'antigravity' };
const win = (id, kind, usedPercent) => ({ id, kind, usedPercent, resetsAt: `${id}-reset` });
const cache = (windows, extra = {}) => ({ usageLimits: { checkedAt: '2026-12-14T23:38:00Z', windows }, ...extra });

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
