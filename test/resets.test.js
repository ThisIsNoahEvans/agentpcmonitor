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

import { createRedeemer } from '../src/actions/resets.js';
import { dispatch } from '../src/mcp/server.js';
import { roleAllows } from '../src/transport/guard.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('MCP only exposes redemption to scoped callers and validates before spending', async () => {
  assert.equal(roleAllows('reset', 'admin'), false);
  assert.equal(roleAllows('reset', 'viewer'), true);
  const rpc = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
    name: 'redeem_limit_reset', arguments: { accountId: 'test', ref: 'a'.repeat(64) },
  } };
  let calls = 0;
  const sources = { redeem: () => { calls++; return 'reset'; } };
  assert.ok((await dispatch(rpc, {})).error);
  assert.equal((await dispatch(rpc, sources)).result.isError, false);
  rpc.params.arguments.path = '/bad';
  assert.ok((await dispatch(rpc, sources)).error);
  assert.equal(calls, 1);
});

test('only one caller spends a grant, including across restarts and ambiguous results', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'resets-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const args = { accountId: 'test', ref: 'a'.repeat(64) };
  const sent = [], alerts = [];
  let outcome = 'reset';
  const make = () => createRedeemer({ dir, notify: a => alerts.push(a), lookup: async () => ({
    label: 'Test', creditId: 'grant', reset: { label: 'Full' },
  }), connect: async () => {
    const socket = { close() {}, send(data) {
      sent.push(JSON.parse(data));
      socket.onmessage({ data: JSON.stringify({ _tag: 'Exit', requestId: '1', exit: { _tag: 'Success', value: { outcome } } }) });
    } };
    setImmediate(() => socket.onopen());
    return socket;
  } });
  const redeem = make();
  assert.deepEqual(await Promise.all([redeem(args, 'bot'), redeem(args, 'bot')]), ['reset', 'busy']);
  assert.equal(await make()(args, 'bot'), 'duplicate');
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].payload, { instanceId: 'test', creditId: 'grant' });
  assert.equal(alerts.length, 1);
  args.ref = 'b'.repeat(64);
  outcome = 'nothingToReset';
  assert.equal(await redeem(args, 'bot'), outcome);
  outcome = 'unexpected';
  assert.equal(await redeem(args, 'bot'), 'unknown');
  assert.equal(await make()(args, 'bot'), 'duplicate');
});
