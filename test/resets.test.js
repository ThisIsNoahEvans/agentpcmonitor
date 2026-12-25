import test from 'node:test';
import assert from 'node:assert/strict';
import { parseT3Usage } from '../src/collectors/limits.js';
import { listResets } from '../src/collectors/resets.js';
import { evaluateConditions } from '../src/notify/rules.js';

test('only live reset options are listed, in expiry order, without grant IDs', () => {
  const now = Date.now();
  const expiresAt = new Date(now + 3600000).toISOString();
  const usageLimits = { checkedAt: new Date(now).toISOString(), windows: [{ kind: 'session', usedPercent: 20 }],
    resetCredits: { availableCount: 1, nextCreditId: 'private-grant', nextExpiresAt: expiresAt } };
  const account = { id: 'one', kind: 'claude', updatedAt: now, ...parseT3Usage({ usageLimits }, { id: 'one', kind: 'claude' }, now) };
  const limits = { accounts: [account, { ...account, stale: true }] };
  assert.equal(listResets(limits, now).length, 1);
  assert.equal(listResets(limits, now + 3600000).length, 0);
  assert.ok(!JSON.stringify(account).includes('private-grant'));
  assert.ok(evaluateConditions({ limits, system: { cpu: { loadAvg: [] }, memory: {} }, hardware: { gpu: {} }, t3: { service: {} }, storage: { filesystems: [] }, runners: { runners: [] }, docker: {} }, { now }).some(c => c.key.endsWith(':expiry')));
});
