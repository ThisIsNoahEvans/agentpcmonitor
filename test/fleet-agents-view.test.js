import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ago, render, safeLink } from '../src/public/fleet-agents.js';

// A just-enough DOM: no HTML parsing at all, so anything that renders as an element was built as one.
class Node_ {
  constructor(tag, doc) {
    this.tag = tag; this.ownerDocument = doc; this.children = []; this.attributes = {}; this.listeners = {};
    this.parentNode = null; this.className = ''; this.style = {}; this._text = '';
  }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { this._text = String(v); this.children = []; }
  append(...kids) { for (const k of kids) { k.parentNode = this; this.children.push(k); } }
  remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((c) => c !== this); this.parentNode = null; }
  replaceChildren(...kids) { this.children = []; this.append(...kids); }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  addEventListener(name, fn) { this.listeners[name] = fn; }
  contains(n) { return n === this || this.children.some((c) => c.contains?.(n)); }
}
class Text_ { constructor(t) { this._t = t; } get textContent() { return this._t; } }

function makeDoc() {
  const doc = {
    activeElement: null,
    createElement: (tag) => new Node_(tag, doc),
    createTextNode: (t) => new Text_(t),
    getElementById: (id) => doc.head.children.find((c) => c.id === id) || null,
  };
  doc.body = new Node_('body', doc);
  doc.head = new Node_('head', doc);
  doc.activeElement = doc.body;
  return doc;
}
const all = (n, out = []) => { if (n.tag) { out.push(n); n.children.forEach((c) => all(c, out)); } return out; };
const byTag = (n, tag) => all(n).filter((x) => x.tag === tag);
const byText = (n, tag, text) => byTag(n, tag).find((x) => x.textContent.includes(text));

const NOW = Date.now();
const machine = (id, over = {}) => ({
  id, name: `PC ${id}`, local: id === 'local', status: 'online', platform: 'Linux', seen: NOW, counts: { running: 1, waiting: 0, stalled: 0 },
  readings: { memory: { state: 'ok', text: '20% of memory in use' }, thermal: null, disk: { state: 'warn', text: '/ 91% full' }, battery: null },
  signals: Object.fromEntries(['input', 'stalled', 'completion', 'disconnect', 'memory', 'thermal', 'disk', 'battery'].map((k) => [k, { state: k === 'thermal' ? 'unavailable' : 'available', note: `${k} note` }])),
  ...over,
});
const data = (over = {}) => ({
  v: 1,
  machines: [machine('a'), machine('b', { counts: null, status: 'offline' })],
  inbox: [
    { id: 'wait:a:1', pcId: 'a', pcName: 'PC a', threadId: '1', kind: 'approval', title: 'Fix <img src=x onerror=alert(1)>', project: 'Proj', since: NOW - 5 * 60_000, url: 'https://t3.example/threads/e/1', stale: false, detail: 'Needs approval' },
    { id: 'wait:a:2', pcId: 'a', pcName: 'PC a', threadId: '2', kind: 'question', title: 'Evil link', project: '', since: NOW, url: 'javascript:alert(1)', stale: false, detail: 'Has a question' },
    { id: 'stalled:b:3', pcId: 'b', pcName: 'PC b', threadId: '3', kind: 'stalled', title: 'Old', project: 'P', since: NOW - 3_600_000, url: null, stale: true, detail: 'No activity' },
    { id: 'run:a:r:failed', pcId: 'a', pcName: 'PC a', threadId: null, kind: 'failed', title: 'Broken', project: '', since: NOW - 60_000, url: null, stale: false, detail: 'Run failed' },
  ],
  timeline: [
    { id: 't1', at: NOW - 60_000, pcId: 'a', pcName: 'PC a', type: 'approval', severity: 'warn', title: 'PC a: needs approval', detail: 'Proj · Fix', url: 'https://t3.example/threads/e/1' },
    { id: 't2', at: NOW - 3_600_000, pcId: 'b', pcName: 'PC b', type: 'offline', severity: 'warn', title: 'PC b stopped responding', detail: '', url: null },
    { id: 't3', at: NOW - 7_200_000, pcId: 'a', pcName: 'PC a', type: 'finished', severity: 'info', title: 'PC a: agent finished (9m)', detail: '', url: null },
  ],
  alerts: [{ id: 'x', pcId: 'a', pcName: 'PC a', title: 'PC a: needs approval', status: 'sent', at: NOW - 50_000 }, { id: 'y', pcId: 'b', pcName: 'PC b', title: 'PC b stopped responding', status: 'held', reason: 'quiet hours', at: NOW - 40_000 }],
  categories: [{ id: 'input', label: 'Agent needs you' }],
  settings: { quiet: { enabled: false, start: '22:00', end: '07:00', tz: 'UTC', bypassCritical: true }, bypassInput: false, snoozes: {}, summaries: { morning: { enabled: true, time: '08:00', tz: 'UTC' }, overnight: { enabled: true } } },
  ...over,
});
const pcs = (...ids) => ids.map((id) => ({ id, status: 'online' }));

function mount(view, { snapshot, list = pcs('a', 'b'), scope = 'all', selectPC } = {}) {
  const doc = makeDoc();
  const root = new Node_('div', doc);
  doc.body.append(root);
  const args = { snapshot, pcs: list, scope, view, selectPC };
  render(root, args);
  return { doc, root, again: () => render(root, args) };
}

function withFetch(handler, fn) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push({ url, opts, body });
    return { ok: true, status: 200, json: async () => handler(body) };
  };
  return Promise.resolve(fn(calls)).finally(() => { globalThis.fetch = real; });
}
const settle = () => new Promise((r) => setTimeout(r, 5));

test('overview shows what needs you with direct T3 links, and never builds markup from remote text', () => {
  const { root } = mount('overview', { snapshot: { fleet: { agents: data() } } });
  const text = root.textContent;
  assert.match(text, /Agents across your PCs/);
  assert.match(text, /2\s*need you/);
  assert.match(text, /<img src=x onerror=alert\(1\)>/, 'shown as text');
  assert.equal(byTag(root, 'img').length, 0);
  const links = byTag(root, 'a').filter((a) => /^https?:/.test(a.href || ''));
  assert.ok(links.length > 0);
  assert.ok(links.every((a) => a.href === 'https://t3.example/threads/e/1' && a.rel === 'noopener noreferrer' && a.target === '_blank'));
  assert.ok(byTag(root, 'a').every((a) => !/^javascript:/i.test(a.href || '')));
  assert.match(text, /No T3 link available/, 'a rejected or missing link says so');
  assert.ok(byTag(root, 'a').some((a) => a.attributes['data-goto'] === 'agents'));
});

test('scope limits everything to the selected machines', () => {
  const { root } = mount('agents', { snapshot: { fleet: { agents: data() } }, list: pcs('b'), scope: 'b' });
  const text = root.textContent;
  assert.doesNotMatch(text, /needs approval/);
  assert.match(text, /Old/);
  assert.match(text, /last known, PC not responding/);
  assert.doesNotMatch(text, /PC a/);
});

test('missing agent data is stated, not shown as an empty inbox', () => {
  for (const snapshot of [{}, { fleet: {} }, null]) {
    const { root } = mount('agents', { snapshot });
    assert.match(root.textContent, /Fleet agent data is unavailable/);
    assert.doesNotMatch(root.textContent, /Nothing is waiting/);
  }
});

test('machines that report no T3 data are called out instead of counted as idle', () => {
  const d = data({ inbox: [], machines: [machine('a', { counts: null })] });
  const { root } = mount('agents', { snapshot: { fleet: { agents: d } }, list: pcs('a') });
  assert.match(root.textContent, /No T3 data from PC a/);
  assert.match(root.textContent, /T3 data unavailable/);
  assert.match(root.textContent, /Agent activity is unavailable for every machine here/);
  const d2 = data({ inbox: [], machines: [machine('a')] });
  assert.match(mount('overview', { snapshot: { fleet: { agents: d2 } }, list: pcs('a') }).root.textContent, /Nothing is waiting on you/);
});

test('an empty scope says there are no machines', () => {
  assert.match(mount('agents', { snapshot: { fleet: { agents: data() } }, list: [] }).root.textContent, /No machines in this view/);
});

test('the agents view lists signals per machine with unavailable ones marked', () => {
  const { root } = mount('agents', { snapshot: { fleet: { agents: data() } } });
  const text = root.textContent;
  assert.match(text, /Inbox/);
  assert.match(text, /Machines and signals/);
  assert.match(text, /Activity timeline/);
  assert.match(text, /Thermal: unavailable/);
  assert.match(text, /Disk: warn/);
  assert.match(text, /Unknown while not responding/);
  assert.match(text, /Held/);
  assert.match(text, /quiet hours/);
  assert.equal(byTag(root, 'details').length, 2);
});

test('clicking a machine name selects it in the shell', () => {
  const picked = [];
  const { root } = mount('agents', { snapshot: { fleet: { agents: data() } }, selectPC: (id) => picked.push(id) });
  const btn = byTag(root, 'button').find((b) => b.textContent === 'PC b');
  btn.listeners.click();
  assert.deepEqual(picked, ['b']);
});

test('timeline filters narrow the list and the hourly strip covers 24 hours', () => {
  const { root, again } = mount('agents', { snapshot: { fleet: { agents: data() } } });
  assert.equal(byTag(root, 'i').length, 24);
  const chip = byTag(root, 'button').find((b) => b.textContent === 'Connection');
  chip.listeners.click();
  const timeline = byText(root, 'section', 'Activity timeline');
  assert.match(timeline.textContent, /PC b stopped responding/);
  assert.doesNotMatch(timeline.textContent, /agent finished/);
  again();
});

test('other views render nothing', () => {
  const { root } = mount('machine', { snapshot: { fleet: { agents: data() } } });
  assert.equal(root.children.length, 0);
  assert.equal(root.textContent, '');
});

test('settings are read-only for viewers and the form posts for admins', async () => {
  await withFetch((b) => (b.op === 'state' ? { ok: true, canEdit: false } : { ok: true }), async (calls) => {
    const { root } = mount('agents', { snapshot: { fleet: { agents: data() } } });
    await settle();
    assert.deepEqual(calls.map((c) => c.body.op), ['state']);
    assert.equal(calls[0].url, '/api/fleet/agents');
    assert.equal(calls[0].opts.credentials, 'same-origin');
    assert.match(root.textContent, /Read-only: an admin is needed/);
    assert.ok(byTag(root, 'input').every((i) => i.disabled), 'every input is disabled');
  });

  await withFetch((b) => (b.op === 'state' ? { ok: true, canEdit: true } : { ok: true, settings: data().settings }), async (calls) => {
    const { root } = mount('agents', { snapshot: { fleet: { agents: data() } } });
    await settle();
    const save = byTag(root, 'button').find((b) => b.textContent === 'Save quiet hours');
    assert.ok(save, 'admins get the save button');
    await save.listeners.click();
    const quiet = calls.find((c) => c.body.op === 'quiet');
    assert.deepEqual(Object.keys(quiet.body.quiet).sort(), ['bypassCritical', 'enabled', 'end', 'start', 'tz']);
    const snooze = byTag(root, 'button').find((b) => b.textContent === '1 hour');
    await snooze.listeners.click();
    assert.equal(calls.find((c) => c.body.op === 'snooze').body.until, '1h');
    const dismiss = byTag(root, 'button').find((b) => b.textContent === 'Dismiss');
    await dismiss.listeners.click();
    assert.equal(calls.find((c) => c.body.op === 'ack').body.id, 'run:a:r:failed');
  });
});

test('an unreachable settings endpoint is reported, not thrown', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('offline'); };
  try {
    const { root } = mount('agents', { snapshot: { fleet: { agents: data() } } });
    await settle();
    assert.match(root.textContent, /Could not reach the monitor/);
  } finally { globalThis.fetch = real; }
});

test('re-rendering unchanged data keeps the same nodes, so form input is not lost', async () => {
  await withFetch(() => ({ ok: true, canEdit: true }), async () => {
    const { root, again } = mount('agents', { snapshot: { fleet: { agents: data() } } });
    await settle();
    const before = byTag(root, 'input')[1];
    again();
    again();
    assert.equal(byTag(root, 'input')[1], before);
  });
});

test('helpers: link safety and ages', () => {
  assert.equal(safeLink('https://x.example/a'), 'https://x.example/a');
  for (const bad of ['javascript:1', 'data:text/html,1', 'file:///x', '', null, 12]) assert.equal(safeLink(bad), null);
  assert.equal(ago(NOW, NOW), 'just now');
  assert.equal(ago(NOW - 5 * 60_000, NOW), '5m ago');
  assert.equal(ago(NOW - 3 * 3_600_000, NOW), '3h ago');
  assert.equal(ago(NOW - 5 * 86_400_000, NOW), '5d ago');
  assert.equal(ago(undefined, NOW), 'time unknown');
});
