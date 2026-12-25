import assert from 'node:assert/strict';
import test from 'node:test';
import { dispatch } from '../src/mcp/server.js';

const sources = {
  snapshot: async () => ({
    ts: 123,
    pcs: [{ id: 'local' }, { id: 'remote', status: 'offline', seen: 99, extensions: {
      analytics: { accounts: [{ provider: 'Claude', weeklyUsedPct: 42, access_token: 'hidden' }] },
    } }],
    processes: { topCpu: [{ pid: 3, cmd: 'hidden', args: 'hidden' }] },
    runners: { busyCount: 1, lastJournalError: 'hidden' },
    usage: { tokens: 450, note: 'Bearer hidden' },
  }),
  history: (metric, range) => ({ metric, range, points: Array.from({ length: 4000 }, (_, i) => [i, 42]) }),
};
const rpc = (method, params) => dispatch({ jsonrpc: '2.0', id: 0, method, params }, sources);
const call = (name, args) => rpc('tools/call', { name, arguments: args });
async function read(name, args) {
  const { result } = await call(name, args);
  assert.ok(!result.isError);
  assert.doesNotMatch(result.content[0].text, /hidden/);
  return JSON.parse(result.content[0].text);
}

test('MCP discovery, negotiation, notifications and closed tool set', async () => {
  assert.equal((await rpc('initialize', { protocolVersion: '2025-06-18' })).result.protocolVersion, '2025-06-18');
  assert.equal(await dispatch({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  const { tools } = (await rpc('tools/list')).result;
  assert.equal(tools.length, 11);
  assert.ok(tools.every(t => t.annotations.readOnlyHint && !t.inputSchema.additionalProperties));
  assert.equal((await rpc('actions/run')).error.code, -32601);
  for (const [name, args] of [['restart_runner'], ['constructor'], ['fleet_report', { module: 'management', action: 'wake' }],
    ['metric_history', {}], ['metric_history', { metric: 'disk', range: '2h' }], ['list_machines', { offset: -1 }]]) {
    assert.equal((await call(name, args)).error.code, -32602);
  }
});

test('MCP preserves stale metadata and usage counts, filters before selecting fields', async () => {
  assert.equal((await read('list_machines')).data.length, 2);
  const { data } = await read('ai_accounts', { pcId: 'remote' });
  assert.equal(data.status, 'offline');
  assert.equal(data.seen, 99);
  assert.equal(data.limits.accounts[0].weeklyUsedPct, 42);
  assert.equal((await read('ai_usage')).data.usage.tokens, 450);
  assert.equal((await read('github_runners')).data.runners.busyCount, 1);
  assert.deepEqual((await read('machine_details', { section: 'processes' })).data.topCpu, [{ pid: 3 }]);
  for (const path of ['/topCpu/0/cmd', '/__proto__']) {
    assert.ok((await call('machine_details', { section: 'processes', path })).result.isError);
  }
  assert.ok((await call('ai_accounts', { pcId: 'unknown' })).result.isError);
});

test('MCP pages long history without losing points', async () => {
  const args = { metric: 'gpu' };
  assert.ok((await read('metric_history', args)).selectPaths.includes('/points'));
  const page = await read('metric_history', { ...args, path: '/points' });
  assert.equal(page.nextOffset, page.data.length);
  const rest = await read('metric_history', { ...args, path: '/points', offset: page.nextOffset });
  assert.deepEqual([...page.data, ...rest.data], sources.history().points);
});
