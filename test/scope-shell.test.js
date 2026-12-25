import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';

const html = await fs.readFile(new URL('../src/public/index.html', import.meta.url), 'utf8');
const appSrc = await fs.readFile(new URL('../src/public/app.js', import.meta.url), 'utf8');

/** Minimal DOM for the router: elements are plain objects with the attributes tabs.js touches. */
function fakeDom() {
  const make = (attrs = {}) => {
    const el = {
      ...attrs,
      dataset: { ...(attrs.dataset || {}) },
      attrs: {},
      classList: {
        set: new Set(attrs.classes || []),
        toggle(c, on) { if (on ?? !this.set.has(c)) this.set.add(c); else this.set.delete(c); },
        add(c) { this.set.add(c); },
        remove(c) { this.set.delete(c); },
        contains(c) { return this.set.has(c); },
      },
      setAttribute(k, v) { this.attrs[k] = v; },
      addEventListener() {},
      querySelector() { return null; },
      querySelectorAll() { return []; },
      focus() {},
      closest() { return null; },
    };
    return el;
  };
  const tabs = ['overview', 'ai', 'agents', 'machine', 'storage'];
  const els = {
    railTabs: tabs.map((t) => make({ dataset: { tab: t } })),
    panels: tabs.map((t) => make({ dataset: { panel: t } })),
    hostOnly: tabs.map(() => make()),
    ids: Object.fromEntries(['scope-rail', 'scope-strip', 'scope-crumb', 'scope-back', 'view-title'].map((id) => [id, make({ textContent: '', innerHTML: '' })])),
  };
  const listeners = {};
  globalThis.window = {
    events: [],
    dispatchEvent(e) { this.events.push(e); },
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
  };
  globalThis.CustomEvent = class { constructor(type, init) { this.type = type; this.detail = init?.detail; } };
  globalThis.Event = class { constructor(type) { this.type = type; } };
  globalThis.CSS = { escape: (s) => s };
  globalThis.requestAnimationFrame = (fn) => fn();
  globalThis.location = { hash: '#machine/peer-0' };
  globalThis.history = { pushes: [], pushState(_, __, h) { this.pushes.push(h); location.hash = h; }, replaceState(_, __, h) { location.hash = h; } };
  globalThis.localStorage = { data: {}, getItem(k) { return this.data[k] ?? null; }, setItem(k, v) { this.data[k] = String(v); } };
  globalThis.document = {
    title: '',
    activeElement: null,
    body: make(),
    getElementById: (id) => els.ids[id] || null,
    querySelector: () => null,
    querySelectorAll(sel) {
      if (sel === '.rail .tab') return els.railTabs;
      if (sel === '.panel') return els.panels;
      if (sel === '[data-host-only]') return els.hostOnly;
      return [];
    },
    addEventListener() {},
  };
  return els;
}

test('router scopes views to All PCs or one PC and keeps hub panels inert elsewhere', async (t) => {
  const els = fakeDom();
  t.after(() => { for (const k of ['window', 'document', 'location', 'history', 'localStorage', 'CSS', 'CustomEvent', 'Event', 'requestAnimationFrame']) delete globalThis[k]; });
  const tabs = await import('../src/public/tabs.js');
  assert.deepEqual(tabs.parseHash('#pcs'), { view: 'overview', scope: 'all' }, 'legacy All PCs links still work');
  assert.deepEqual(tabs.parseHash('#machine/local/runners'), { view: 'machine', scope: 'local', sub: 'runners' });
  assert.deepEqual(tabs.parseHash('#machine/local/nope'), { view: 'machine', scope: 'local' }, 'unknown sections are ignored');
  assert.ok(!tabs.subsFor('machine', 'peer').some((x) => ['worktrees'].includes(x.id)), 'hub-only sections stay with the hub');
  for (const kind of ['peer', 'all', 'local']) assert.ok(tabs.subsFor('machine', kind).some(s => s.id === 'runners'));
  assert.equal(tabs.parseHash('#nope'), null);
  assert.equal(tabs.getActiveTab(), 'machine');

  const pcs = [{ id: 'local', hostname: 'hub', status: 'online', threads: [] }, { id: 'peer-0', hostname: 'lap<top>', status: 'online', threads: null }];
  tabs.configurePCs(pcs);
  assert.equal(tabs.getScope(), 'peer-0', 'scope from the URL survives the first snapshot');
  assert.equal(document.body.dataset.scopeKind, 'peer');
  assert.ok(els.hostOnly.every((el) => el.inert === true), 'hub panels are inert under a peer');
  assert.equal(els.ids['scope-crumb'].textContent, 'lap<top>');
  assert.match(els.ids['scope-rail'].innerHTML, /lap&lt;top&gt;/);
  assert.match(els.ids['scope-rail'].innerHTML, /aria-checked="true"[^>]*>\s*<i class="sdot online"/);

  tabs.selectScope('local');
  assert.equal(document.body.dataset.scopeKind, 'local');
  assert.ok(els.hostOnly.every((el) => el.inert === false));
  assert.equal(location.hash, '#machine/local');
  assert.deepEqual(history.pushes, ['#machine/local'], 'drilldown is undoable with Back');

  tabs.selectTab('storage');
  assert.equal(location.hash, '#storage/local', 'scope persists across views');
  assert.equal(localStorage.getItem('scope'), 'local');

  tabs.selectScope('all');
  assert.equal(location.hash, '#storage');
  assert.equal(document.body.dataset.scopeKind, 'all');
  const last = window.events.filter((e) => e.type === 'apm:scope').at(-1);
  assert.deepEqual(last.detail, { tab: 'storage', scope: 'all', highlight: null });

  tabs.selectScope('peer-9');
  assert.equal(tabs.getScope(), 'all', 'unknown PCs fall back to All PCs');

  tabs.configurePCs([pcs[0]]);
  assert.equal(tabs.getScope(), 'local', 'single-PC installs always show the hub');
  assert.equal(tabs.isMulti(), false);
  assert.equal(els.ids['scope-rail'].innerHTML, '');
});

test('every view has a scope view, hub-only detail and a feature slot host', () => {
  for (const view of ['overview', 'ai', 'agents', 'machine', 'storage']) {
    const panel = html.slice(html.indexOf(`data-panel="${view}"`));
    const body = panel.slice(0, panel.indexOf('</section>\n\n') + 1 || undefined);
    assert.match(panel, new RegExp(`^data-panel="${view}">\\s*<div class="scope-view" id="sv-${view}"></div>\\s*<div class="host-detail [\\w-]+" data-host-only>`));
    assert.ok(html.includes(`<div class="fleet-slots" data-slots="${view}"></div>`), view);
    assert.ok(body.length > 0);
  }
  assert.doesNotMatch(html, /data-tab="pcs"/, 'no separate PCs tab');
  assert.ok(html.indexOf('id="scope-rail"') < html.indexOf('data-tab="overview"'), 'selector sits above the views');
});

test('hub controls live only inside hub-only panels', () => {
  const regions = [...html.matchAll(/<div class="host-detail[^"]*" data-host-only>([\s\S]*?)<div class="fleet-slots"/g)].map((m) => m[1]).join('\n');
  for (const id of ['btn-refresh-limits', 'btn-refresh-storage', 'btn-dry-cleanup', 'btn-run-cleanup', 'btn-docker-prune', 'procs', 'agents', 'wt-table', 'm-cpu']) {
    assert.ok(regions.includes(`id="${id}"`), `${id} must be hub-only`);
  }
});

test('shell loads only the contracted feature modules and forwards fleet deltas', () => {
  assert.match(appSrc, /FLEET_FEATURES = \['history', 'agents', 'analytics', 'health', 'management'\]/);
  assert.match(appSrc, /import\(`\/fleet-\$\{name\}\.js`\)/);
  assert.match(appSrc, /const fleetDelta = applyFleetDelta\(snap, d\)/);
  assert.match(appSrc, /fleet: fleetDelta\.fleet/);
  assert.match(appSrc, /mod\.render\(root, ctx\)/);
  for (const action of ['refreshLimitsAction', 'rescanStorageAction', 'runCleanupAction']) {
    assert.match(appSrc, new RegExp(`function ${action}\\([^)]*\\) \\{\\n  ensureHubScope\\(\\);`), `${action} acts on the hub in view`);
  }
});

test('every section has a visibility rule and at least one panel', async () => {
  const css = await fs.readFile(new URL('../src/public/style.css', import.meta.url), 'utf8');
  const pub = new URL('../src/public/', import.meta.url);
  const src = (await Promise.all(['index.html', 'app.js', 'fleet-agents.js', 'fleet-history.js'].map((f) => fs.readFile(new URL(f, pub), 'utf8')))).join('\n');
  const tabsSrc = await fs.readFile(new URL('tabs.js', pub), 'utf8');
  const ids = [...tabsSrc.slice(tabsSrc.indexOf('export const SUBS'), tabsSrc.indexOf('export function subsFor')).matchAll(/id: '(\w+)'/g)].map((m) => m[1]);
  assert.ok(ids.length > 10);
  for (const id of ids) {
    assert.ok(css.includes(`body[data-sub="${id}"] .panel [data-in]:not([data-in="${id}"])`), `${id} has no CSS rule`);
    assert.match(src, new RegExp(`data-in="${id}"|'data-in', '${id}'|section: '${id}'|'${id}'[,\\s]`), `${id} has no panel`);
  }
});
