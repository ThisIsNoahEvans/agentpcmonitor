import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyFleetDelta, combinedAttention, fleetAttention, freshness, navMeta, normalizePCs, renderScopeView, scopedPCs,
} from '../src/public/pcs.js';

const NOW = 1_800_000_000_000;
const hubSnapshot = {
  ts: NOW,
  system: { host: { hostname: 'hub', uptimeSec: 100, platform: 'linux' }, cpu: { model: 'Ryzen', cores: 16, usagePct: 12 }, memory: { total: 100, used: 40 } },
  storage: { filesystems: [{ mount: '/', totalBytes: 1000, usedBytes: 500 }] },
  limits: { accounts: [{ id: 'hub-acct', label: 'Hub Claude', sessionUsedPct: 20, weeklyUsedPct: 30 }] },
};

function fleet() {
  return [
    { id: 'local', status: 'online', hostname: 'hub', platform: 'Linux', cpu: 10, memory: { total: 100, used: 50 }, disk: { root: '/', total: 100, used: 10 }, threads: [] },
    {
      id: 'peer-0', status: 'online', hostname: '<laptop>', platform: 'Darwin', seen: NOW - 5_000, cpu: 0,
      memory: { total: 100, used: 0, pressure: 'critical' }, disk: { root: '/', total: 100, used: 96 },
      battery: { percent: 8, charging: false }, tools: ['codex', '<b>'],
      threads: [
        { id: 't1', title: '<script>x</script>', project: 'p', state: 'waiting', url: 'javascript:alert(1)' },
        { id: 't2', title: 'Build', project: 'p', state: 'running', url: 'https://example.test/t2', resources: { cpu: 12.4, memory: 2048 } },
        { id: 't3', title: 'Broke', project: 'p', state: 'failed' },
      ],
    },
    { id: 'peer-1', status: 'offline', hostname: 'desk', platform: 'Windows', seen: NOW - 3_600_000, cpu: 55, memory: { total: 100, used: 90 }, disk: { total: 100, used: 20 }, threads: [{ title: 'old' }] },
    { id: 'peer-2', status: 'connecting', hostname: 'new' },
  ];
}

test('normalizePCs always includes the hub and keeps missing distinct from zero', () => {
  const pcs = normalizePCs({ ...hubSnapshot, pcs: [] });
  assert.equal(pcs.length, 1);
  assert.equal(pcs[0].id, 'local');
  assert.equal(pcs[0].threads, null, 'unknown T3 activity stays null, not []');
  assert.equal(pcs[0].seen, NOW);
  const withPeers = normalizePCs({ ...hubSnapshot, pcs: [{ id: 'peer-0', status: 'weird', hostname: 'x' }, { status: 'online' }] });
  assert.deepEqual(withPeers.map((p) => p.id), ['local', 'peer-0'], 'hub synthesised, id-less entries dropped');
  assert.equal(withPeers[1].status, 'offline', 'unknown status treated as offline');
  assert.deepEqual(scopedPCs(withPeers, 'peer-0').map((p) => p.id), ['peer-0']);
  assert.deepEqual(scopedPCs(withPeers, 'gone'), []);
});

test('freshness separates live, stale and never-reported PCs', () => {
  assert.equal(freshness({ status: 'online', seen: NOW - 5_000 }, NOW), 'Live');
  assert.equal(freshness({ status: 'stale', seen: NOW - 120_000 }, NOW), '2m ago');
  assert.equal(freshness({ status: 'connecting' }, NOW), 'Connecting');
  assert.equal(freshness({ status: 'offline' }, NOW), 'Never reported');
});

test('fleet attention flags failures, waiting input, capacity and offline PCs worst first', () => {
  const items = fleetAttention(fleet(), {});
  const text = items.map((i) => i.text);
  assert.equal(items[0].sev, 'bad');
  assert.ok(text.includes('<laptop>: disk 96%'));
  assert.ok(text.includes('<laptop>: 1 failed thread'));
  assert.ok(text.includes('<laptop>: 1 waiting for input'));
  assert.ok(text.includes('<laptop>: memory pressure critical'));
  assert.ok(text.includes('<laptop>: battery 8%'));
  assert.ok(text.includes('desk: offline'));
  assert.ok(!text.some((t) => t.startsWith('desk: memory')), 'offline PCs do not raise live capacity alerts');
  assert.ok(!text.some((t) => t.startsWith('new:')), 'connecting PCs are not failures yet');
  const merged = combinedAttention(fleet(), {}, [{ sev: 'bad', tab: 'machine', text: '2 runners down', highlight: 'runners-grid' }]);
  const hub = merged.find((i) => i.scope === 'local');
  assert.deepEqual(hub, { sev: 'bad', scope: 'local', tab: 'machine', highlight: 'runners-grid', text: 'hub: 2 runners down' });
});

test('All PCs overview combines work, attention and capacity with escaped peer data', () => {
  const html = renderScopeView('overview', 'all', fleet(), { snapshot: hubSnapshot, now: NOW });
  assert.match(html, /2<small> \/ 4<\/small><\/b> PCs online/);
  assert.match(html, /T3 data from 2 of 4 PCs/);
  assert.match(html, /&lt;laptop&gt;/);
  assert.doesNotMatch(html, /<script>|<laptop>|javascript:/);
  assert.match(html, /href="https:\/\/example.test\/t2"/);
  assert.match(html, /12% CPU · 2.0 KB/);
  assert.match(html, /data-scope-select="peer-0" data-view="overview"/, 'rows drill down into a PC');
  // Measured zero is 0%, missing (offline/connecting) is an em dash.
  assert.match(html, /<small>CPU<\/small>\s*<b>0%<\/b>/);
  assert.match(html, /<small>CPU<\/small>\s*<b>—<\/b>/);
  const work = html.slice(html.indexOf('Active work'));
  assert.ok(work.indexOf('>Failed<') < work.indexOf('>Waiting<') && work.indexOf('>Waiting<') < work.indexOf('>Running<'), 'failures, then input, then running');
});

test('every view renders combined and per-PC scopes without hub data leaking to peers', () => {
  for (const view of ['overview', 'ai', 'agents', 'machine', 'storage']) {
    const all = renderScopeView(view, 'all', fleet(), { snapshot: hubSnapshot, now: NOW });
    assert.ok(all.length > 0, `${view} all`);
    for (const id of ['peer-0', 'peer-1', 'peer-2']) {
      const html = renderScopeView(view, id, fleet(), { snapshot: hubSnapshot, now: NOW });
      assert.doesNotMatch(html, /Hub Claude|Ryzen/, `${view}/${id} must not show hub data`);
      assert.match(html, /data-scope-select="all"/, `${view}/${id} offers a way back`);
    }
    assert.equal(renderScopeView(view, 'local', fleet(), { snapshot: hubSnapshot, now: NOW }), '', 'hub uses its rich panels');
  }
  const ai = renderScopeView('ai', 'all', fleet(), { snapshot: hubSnapshot, now: NOW });
  assert.match(ai, /Hub Claude/, 'hub accounts appear under the hub in All PCs');
  assert.match(ai, /AI limits not reported by Darwin/);
  assert.match(ai, /&lt;b&gt;/);
  const machine = renderScopeView('machine', 'peer-0', fleet(), { now: NOW });
  assert.match(machine, /Processes<\/dt><dd class="">Not reported/);
  assert.match(machine, /Thermal<\/dt><dd class="">Not reported/);
  const offline = renderScopeView('machine', 'peer-1', fleet(), { now: NOW });
  assert.match(offline, /Last known system/);
  assert.match(renderScopeView('overview', 'peer-2', fleet(), { now: NOW }), /Connecting over SSH/);
  assert.match(renderScopeView('agents', 'peer-1', fleet(), { now: NOW }), /Current activity unavailable/);
  assert.match(renderScopeView('overview', 'missing', fleet(), { now: NOW }), /no longer configured/);
});

test('rail badges summarise the scope', () => {
  const pcs = fleet();
  assert.deepEqual(navMeta('agents', pcs, {}), { t: '1 failed', c: 'bad' });
  assert.deepEqual(navMeta('machine', pcs, {}), { t: '2/4', c: 'warn' });
  assert.deepEqual(navMeta('storage', pcs, {}), { t: '96%', c: 'bad' });
  assert.deepEqual(navMeta('agents', [pcs[2]], {}), { t: '', c: '' }, 'no data is not zero');
});

test('SSE deltas keep PC extensions by id and merge fleet feature keys', () => {
  const init = {
    pcs: [{ id: 'local', cpu: 1, extensions: { health: { ok: true } } }, { id: 'peer-0', cpu: 2, extensions: { agents: { n: 1 } } }],
    fleet: { history: { a: 1 }, health: { b: 2 } },
  };
  // Tick PCs carry no extensions: previous ones survive by id; PCs that left lose theirs.
  let next = applyFleetDelta(init, { pcs: [{ id: 'peer-0', cpu: 9 }, { id: 'peer-1', cpu: 3 }] });
  assert.deepEqual(next.pcs, [{ id: 'peer-0', cpu: 9, extensions: { agents: { n: 1 } } }, { id: 'peer-1', cpu: 3 }]);
  assert.equal(next.fleet, init.fleet, 'fleet untouched without a fleet delta');
  const afterRemoval = applyFleetDelta({ pcs: next.pcs }, { pcs: [{ id: 'local', cpu: 1 }] });
  assert.deepEqual(afterRemoval.pcs, [{ id: 'local', cpu: 1 }], 'local extensions are not resurrected after removal');

  // Changed extensions only; null clears; works without a pcs section.
  next = applyFleetDelta(init, { pcExtensions: { local: null, 'peer-0': { agents: { n: 2 } } } });
  assert.deepEqual(next.pcs, [{ id: 'local', cpu: 1 }, { id: 'peer-0', cpu: 2, extensions: { agents: { n: 2 } } }]);
  assert.equal(init.pcs[0].extensions.health.ok, true, 'previous snapshot is not mutated');

  // Fleet keys merge; null removes a key.
  next = applyFleetDelta(init, { fleet: { history: { a: 5 }, health: null, analytics: { c: 3 } } });
  assert.deepEqual(next.fleet, { history: { a: 5 }, analytics: { c: 3 } });
  assert.deepEqual(init.fleet, { history: { a: 1 }, health: { b: 2 } });
  assert.equal(applyFleetDelta(init, {}).pcs, init.pcs, 'no-op ticks keep identity');
});

test('structured memory pressure and thermal readings are spelled out', () => {
  const pc = (extra) => ({ id: 'p', status: 'online', hostname: 'p', seen: 1, ...extra });
  const html = (p) => renderScopeView('machine', 'p', [p, { id: 'q', status: 'online' }], { now: 2 });
  assert.match(html(pc({ memory: { total: 10, used: 1, pressure: { someAvg10Pct: 3.4, fullAvg10Pct: 1 } } })), /3% stalled/);
  assert.match(html(pc({ memory: { total: 10, used: 1, pressure: { freePct: 4 } }, thermal: { speedLimitPct: 80 } })), /class="bad">4% free[\s\S]*CPU limited to 80%/);
  assert.doesNotMatch(html(pc({ memory: { total: 10, used: 1, pressure: {} }, thermal: {} })), /object Object|Reported</);
});
