import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine } from '../src/notify/engine.js';
import {
  budgetConditions, buildResolver, OTHER_PROJECT, parseProjectBudgets, parseRates, parseTokens, summarizeUsage,
} from '../src/collectors/usageCore.js';

const NOW = new Date(2026, 11, 7, 15, 0, 0).getTime();
const DAY = 86_400_000;
const rec = (daysAgo, cwd, output, extra = {}) => ({ ts: NOW - daysAgo * DAY, cwd, input: 0, output, cacheRead: 0, cacheWrite: 0, ...extra });

const resolve = buildResolver(
  [{ id: 'p1', title: 'Alpha' }, { id: 'p2', title: 'Beta' }],
  [
    { path: '/code/alpha', projectId: 'p1' },
    { path: '/wt/beta/feature-x', projectId: 'p2' },
    { path: '/code/alpha/nested', projectId: 'p2' },
    { path: '/gone', projectId: 'deleted' },
  ],
);

test('cwd is attributed by longest path prefix, worktrees included', () => {
  assert.equal(resolve('/code/alpha').id, 'p1');
  assert.equal(resolve('/code/alpha/src/deep').id, 'p1');
  assert.equal(resolve('/code/alpha/nested/x').id, 'p2');
  assert.equal(resolve('/wt/beta/feature-x/src').id, 'p2');
  assert.equal(resolve('/code/alphabet'), OTHER_PROJECT);
  assert.equal(resolve('/gone/x'), OTHER_PROJECT);
  assert.equal(resolve(null), OTHER_PROJECT);
});

test('records roll up into today, 7 and 30 day ranges per project', () => {
  const s = summarizeUsage([
    rec(0, '/code/alpha', 100, { input: 10, cacheWrite: 5, cacheRead: 999 }),
    rec(3, '/code/alpha', 200),
    rec(20, '/code/alpha', 400),
    rec(45, '/code/alpha', 800), // outside the window
    rec(1, '/wt/beta/feature-x', 50),
    rec(2, '/elsewhere', 7),
  ], resolve, { now: NOW });
  const alpha = s.projects.find((p) => p.id === 'p1');
  assert.equal(alpha.today.tokens, 115);
  assert.equal(alpha.today.cacheRead, 999);
  assert.equal(alpha.week.tokens, 315);
  assert.equal(alpha.month.tokens, 715);
  assert.equal(s.projects.find((p) => p.id === 'p2').week.tokens, 50);
  assert.equal(s.projects.find((p) => p.id === OTHER_PROJECT.id).week.tokens, 7);
  assert.equal(s.total.month.tokens, 715 + 50 + 7);
  assert.equal(s.projects[0].id, 'p1'); // biggest 7-day user first
  assert.equal(alpha.daily.length, 7);
  assert.equal(alpha.daily[6], 115);
});

test('trend compares against the previous 7 days', () => {
  const s = summarizeUsage([rec(1, '/code/alpha', 300), rec(9, '/code/alpha', 100), rec(1, '/wt/beta/feature-x', 5)], resolve, { now: NOW });
  assert.equal(s.projects.find((p) => p.id === 'p1').trendPct, 200);
  assert.equal(s.projects.find((p) => p.id === 'p2').trendPct, null);
});

test('cost is only derived when rates are configured', () => {
  const r = [rec(0, '/code/alpha', 1_000_000, { input: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000 })];
  assert.equal(summarizeUsage(r, resolve, { now: NOW }).projects[0].today.costUsd, null);
  const rates = parseRates('3,15,0.3,3.75');
  assert.equal(summarizeUsage(r, resolve, { now: NOW, rates }).projects[0].today.costUsd, 22.05);
  assert.equal(parseRates('1,2,3'), null);
});

test('budget settings parse', () => {
  assert.equal(parseTokens('1.5m'), 1_500_000);
  assert.equal(parseTokens('200K'), 200_000);
  assert.equal(parseTokens('abc'), null);
  assert.equal(parseTokens('0'), null);
  assert.deepEqual(parseProjectBudgets('Alpha=2m, bad, Beta=x'), { alpha: { title: 'Alpha', tokens: 2_000_000 } });
});

test('budget conditions cover overall and per-project budgets', () => {
  const usage = summarizeUsage([rec(0, '/code/alpha', 600), rec(0, '/wt/beta/feature-x', 100), rec(2, '/code/alpha', 300)], resolve, { now: NOW });
  const budgets = { daily: 1000, weekly: 1000, projectDaily: parseProjectBudgets('alpha=500,beta=500') };
  const byKey = Object.fromEntries(budgetConditions(usage, budgets).map((c) => [c.key, c]));
  assert.equal(byKey['budget:daily'].raise, false);
  assert.equal(byKey['budget:weekly'].raise, true);
  assert.equal(byKey['budget:project:alpha'].raise, true);
  assert.equal(byKey['budget:project:beta'].raise, false);
  assert.ok(Object.values(byKey).every((c) => c.category === 'limits'));
  assert.deepEqual(budgetConditions(usage, { projectDaily: {} }), []);
  assert.deepEqual(budgetConditions(null, budgets), []);
});

test('a budget alert fires once, recovers, and is filed under the AI limits category', () => {
  const T0 = Date.parse('2026-12-07T12:00:00Z');
  const snap = (spent) => ({
    system: { cpu: { usagePct: 10, loadAvg: [1, 1, 1] }, memory: { usedPct: 30, swapPct: 0, available: 2e10 } },
    hardware: { gpu: { available: false }, sensors: [] },
    t3: { service: { active: true, state: 'active' } },
    storage: { filesystems: [] }, limits: { accounts: [] }, runners: { runners: [] }, docker: { available: true, problems: [] },
    usage: { total: { today: { tokens: spent }, week: { tokens: 0 } }, projects: [], budgets: { daily: 1000 } },
  });
  const run = (engine, spent, s, prefs) => engine.evaluate(snap(spent), [], { now: T0 + s * 1000, ...(prefs ? { prefs } : {}) });
  const engine = createEngine(null, { now: T0 });
  assert.deepEqual(run(engine, 500, 0), []);
  const fired = run(engine, 1200, 10);
  assert.deepEqual(fired.map((a) => a.title), ['Daily AI token budget passed']);
  assert.equal(fired[0].category, 'limits'); // notifier filters on this, so the limits preference applies
  assert.deepEqual(run(engine, 1300, 20), []);
  assert.deepEqual(run(engine, 100, 30).length, 0);
  assert.equal(run(engine, 1200, 40).length, 1); // fires again after recovering
  assert.equal(run(engine, 1200, 50).length, 0);
});
