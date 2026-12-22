import assert from 'node:assert/strict';
import test from 'node:test';
import { recommend, render } from '../src/public/fleet-history.js';

const GIB = 1024 ** 3;

function machine(id, overrides = {}) {
  return {
    id, hostname: id, platform: 'Linux', status: 'online', cpu: 15,
    tools: ['codex'], memory: { pressure: 'normal' }, threads: [],
    disk: { total: 100 * GIB, used: 20 * GIB },
    limits: { accounts: [{ provider: 'Codex', status: 'ok', sessionUsedPct: 10, weeklyUsedPct: 30 }] },
    battery: { percent: 85, charging: true }, ...overrides,
  };
}

test('recommendations rank live workload fit and explain exclusions and unknowns', () => {
  const [ready, busy, uncertain, limited, offline, wrongOS, wrongTool, diskFull] = [
    machine('ready'),
    machine('busy', { cpu: 95, memory: { pressure: 'critical' }, threads: [{ state: 'running' }],
      battery: { percent: 10, charging: false } }),
    machine('uncertain', { tools: null, disk: null, limits: null, battery: null, threads: null }),
    machine('limited', { limits: { accounts: [{ provider: 'Codex', status: 'limited', limitReached: true }] } }),
    machine('offline', { status: 'offline' }),
    machine('wrong OS', { platform: 'Darwin' }),
    machine('wrong tool', { tools: [] }),
    machine('low disk', { disk: { total: 100 * GIB, used: 99 * GIB } }),
  ];
  const results = recommend([busy, offline, wrongOS, wrongTool, diskFull, limited, uncertain, ready],
    { os: 'linux', tool: 'codex' });
  assert.deepEqual(results.slice(0, 3).map(({ pc, kind }) => [pc.id, kind]), [
    ['ready', 'match'], ['busy', 'match'], ['uncertain', 'verify'],
  ]);
  assert.match(results[0].reasons.join(' '), /70% headroom/);
  assert.match(results[1].reasons.join(' '), /critical.*1 active.*On battery at 10%/);
  assert.match(results[2].reasons.join(' '), /tools unknown.*disk space unknown.*activity unknown.*allowance unknown/);
  assert.ok(results.slice(3).every(({ kind }) => kind === 'blocked'));
  assert.deepEqual(results.find(({ pc }) => pc === offline).reasons, ['Unreachable']);
  assert.match(results.find(({ pc }) => pc === limited).reasons[0], /allowance exhausted/);
  const stale = machine('stale limits', { limits: { accounts: [{ provider: 'Codex', stale: true, limitReached: true }] } });
  assert.ok(recommend([stale], { tool: 'codex' })[0].reasons.includes('Provider allowance unknown'));
  const linux = machine('Linux PSI', { memory: { pressure: { someAvg10Pct: 18, fullAvg10Pct: 4 } } });
  const mac = machine('Mac pressure', {
    memory: { pressure: { freePct: 25 } }, thermal: { speedLimitPct: 80 },
  });
  assert.match(recommend([linux])[0].reasons.join(' '), /Memory contention 18% over 10s, 4% full stall/);
  assert.match(recommend([mac])[0].reasons.join(' '), /25% free.*CPU speed limited to 80%/);
});

class Element {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.listeners = {};
    this.style = {};
    this.validity = {};
  }
  append(...children) { this.children.push(...children); }
  replaceChildren() { this.children = []; }
  addEventListener(name, callback) { this.listeners[name] = callback; }
  setAttribute() {}
  getContext() { return null; }
  get valueAsNumber() { return Number(this.value); }
  get text() {
    if (this.tag === 'style' || this.hidden) return '';
    return [this.textContent, ...this.children.map((child) => child.text ?? child)].join(' ');
  }
  find(tag) {
    if (this.tag === tag) return this;
    return this.children.find((child) => child.find?.(tag))?.find(tag);
  }
}

test('Machine shows fleet data or just the selected PC and hide unrelated views', (t) => {
  globalThis.document = { createElement: (tag) => new Element(tag) };
  t.after(() => { delete globalThis.document; });
  const root = new Element('div');
  const now = Date.UTC(2026, 0, 1);
  const pcs = [machine('Host'), machine('<Remote>', { status: 'offline' })];
  const snapshot = { ts: now, fleet: { history: { machines: [
    { id: 'Host', points: [{ t: now, status: 'online', cpu: 15, memory: 30, disk: 20 }], forecast: { status: 'flat' } },
    { id: '<Remote>', points: [{ t: now, status: 'offline' }], forecast: { status: 'unavailable' } },
  ] } } };
  const selected = [];
  const selectPC = (id) => selected.push(id);
  render(root, { snapshot, pcs, scope: 'all', view: 'machine', selectPC });
  assert.match(root.text, /Host.*No sustained disk growth.*<Remote>.*Unreachable.*Top match/);
  root.find('button').listeners.click();
  assert.deepEqual(selected, ['Host']);

  render(root, { snapshot, pcs, scope: '<Remote>', view: 'machine', selectPC });
  assert.match(root.text, /<Remote>.*Unreachable.*Unavailable for this workload/);
  assert.doesNotMatch(root.text, /Host/);

  // The computers board already carries these traces on Overview.
  render(root, { snapshot, pcs, scope: 'all', view: 'overview', selectPC });
  assert.equal(root.text.trim(), '');
});
