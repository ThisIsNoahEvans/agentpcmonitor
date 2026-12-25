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
  outcome = 'noCredit';
  assert.equal(await redeem(args, 'bot'), 'noCredit');
  assert.equal(sent.length, 2, 'no automatic retry');
  outcome = 'reset';
  const retries = await Promise.all([make()(args, 'bot'), make()(args, 'bot')]);
  assert.deepEqual(retries.sort(), ['duplicate', 'reset']);
  assert.equal(sent.length, 3);
  assert.equal(await make()(args, 'bot'), 'duplicate');
  assert.match(await fs.readFile(path.join(dir, 'resets', args.ref + '.jsonl'), 'utf8'), /noCredit/);
  args.ref = 'c'.repeat(64);
  outcome = 'nothingToReset';
  assert.equal(await redeem(args, 'bot'), outcome);
  outcome = 'unexpected';
  assert.equal(await redeem(args, 'bot'), 'unknown');
  assert.equal(await make()(args, 'bot'), 'duplicate');
});

import { pollAccount } from '../src/collectors/limits.js';
import { claudeCredits } from '../src/collectors/resets.js';

test('Claude grants survive omitted fields and throttling, but never an explicit zero or identity change', async t => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'reset-cache-'));
  t.after(() => fs.rm(cacheDir, { recursive: true, force: true }));
  const acc = { id: 'claude', kind: 'claude', provider: 'Claude' };
  const usageLimits = { checkedAt: new Date().toISOString(), windows: [{ kind: 'session', usedPercent: 100 }] };
  const state = new Map(), grants = new Map(), backoffMap = new Map();
  let calls = 0;
  const readClaude = async () => {
    calls++;
    throw Object.assign(Error('throttled'), { rateLimited: true });
  };
  async function poll(resetCredits, email = 'one', cacheOnly = false) {
    await fs.writeFile(path.join(cacheDir, 'claude.json'), JSON.stringify({ version: '1', auth: { email }, usageLimits: { ...usageLimits, resetCredits } }));
    await pollAccount(acc, { cacheDir, state, grants, backoffMap, readClaude, cacheOnly });
    return state.get(acc.id);
  }
  const credit = { availableCount: 1, options: [{ creditId: 'private', availableCount: 1 }] };
  const first = await poll(credit, 'one', true);
  assert.equal(calls, 0);
  const next = await poll();
  assert.equal(next.stale, false);
  assert.equal(next.resetUnverified, true);
  assert.equal(first.resets[0].redeemable, true);
  assert.equal(next.resets[0].ref, first.resets[0].ref);
  assert.equal(next.resets[0].redeemable, false);
  assert.equal((await poll(credit, 'one', true)).resets[0].redeemable, true);
  assert.equal((await poll(undefined, 'one', true)).resets[0].redeemable, false);
  assert.equal(listResets({ accounts: [next] })[0].verified, false);
  assert.deepEqual((await poll(undefined, 'two')).resets, []);
  assert.equal(calls, 1);
  await poll(credit);
  assert.deepEqual((await poll({ availableCount: 0 })).resets, []);
  assert.deepEqual((await poll()).resets, []);
});

test('direct Claude usage fallback reads only eligible, active grants without exposing provider IDs', async t => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'reset-cache-'));
  t.after(() => fs.rm(cacheDir, { recursive: true, force: true }));
  const acc = { id: 'claude', kind: 'claude' };
  const state = new Map();
  const grant = { usable_now: true, id: 'private', type: 'full', resets_left: 1 };
  const resetCredits = claudeCredits({ eligible: true, grants: [grant, { ...grant, paused: true },
    { ...grant, usable_now: false }, { ...grant, ends_at: '2000-01-01' }, { ...grant, resets_left: 0 }] });
  await pollAccount(acc, { cacheDir, state, grants: new Map(), backoffMap: new Map(),
    readClaude: async () => ({ sessionUsedPct: 100, resetCredits }) });
  const result = state.get(acc.id);
  assert.equal(result.resetCreditsAvailable, 1);
  assert.equal(result.resets[0].label, 'Full reset');
  assert.equal(result.resets[0].redeemable, false);
  assert.ok(!JSON.stringify(result).includes('private'));
});

test('MCP reports unavailable balances separately from an empty reset list', async () => {
  const snapshot = () => ({ limits: { accounts: [{ id: 'one', resetUnverified: true, note: 'throttled' }] } });
  const reply = await dispatch({ id: 1, jsonrpc: '2.0', method: 'tools/call', params: { name: 'list_limit_resets' } }, { snapshot });
  const result = JSON.parse(reply.result.content[0].text);
  assert.deepEqual(result.data, []);
  assert.deepEqual(result.unverifiedAccounts, [{ accountId: 'one', reason: 'throttled' }]);
});

test('only a current T3 Claude option with a driver version can be redeemed', () => {
  const acc = { kind: 'claude', id: 'claudeAgent' };
  const resetCredits = { availableCount: 1, nextCreditId: 'grant' };
  const raw = { version: '1', usageLimits: { checkedAt: new Date().toISOString(),
    windows: [{ kind: 'session', usedPercent: 100 }], resetCredits } };
  const ready = () => parseT3Usage(raw, acc).resets[0].redeemable;
  assert.equal(ready(), false);
  resetCredits.options = [{ creditId: 'grant', availableCount: 1 }];
  assert.equal(ready(), true);
  delete raw.version;
  assert.equal(ready(), false);
});
