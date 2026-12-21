// View + scope router. Views: rail, bottom nav, URL hash (#view or #view/pcId), localStorage.
// Scope: 'all' (combined fleet) or one PC id. The hub's rich panels ([data-host-only]) only
// show while the hub itself ('local') is in scope, so local data and controls never appear
// under another PC.
import { esc } from './fmt.js';
import { pcName, scopeMeta } from './pcs.js';

export const TABS = ['overview', 'ai', 'agents', 'machine', 'storage'];
const TITLES = { overview: 'Overview', ai: 'AI', agents: 'Agents', machine: 'Machine', storage: 'Storage' };

const desktopTabs = [...document.querySelectorAll('.rail .tab')];
const mobileTabs = [...document.querySelectorAll('.mobile-nav .mtab')];
const panels = [...document.querySelectorAll('.panel')];
const scopeHosts = [document.getElementById('scope-rail'), document.getElementById('scope-strip')].filter(Boolean);

let current = 'overview';
let requestedScope = 'all';
let pcs = [];
let lastScopeMarkup = '';

const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
};

export function getActiveTab() {
  return current;
}

/** True when more than one PC is configured: otherwise the hub is the only scope. */
export function isMulti() {
  return pcs.length > 1;
}

/** Effective scope: 'all', a known PC id, or 'local' in single-PC installs. */
export function getScope() {
  if (!pcs.length) return requestedScope;
  if (pcs.length === 1) return pcs[0].id;
  if (requestedScope === 'all' || pcs.some((p) => p.id === requestedScope)) return requestedScope;
  return 'all';
}

const scopeKind = (scope) => (scope === 'all' ? 'all' : scope === 'local' ? 'local' : 'peer');

function hashFor(view, scope) {
  return scope === 'all' || !isMulti() ? `#${view}` : `#${view}/${encodeURIComponent(scope)}`;
}

export function parseHash(hash) {
  const [view, scope] = String(hash || '').replace(/^#/, '').split('/');
  if (view === 'pcs') return { view: 'overview', scope: 'all' }; // legacy All PCs tab
  if (!TABS.includes(view)) return null;
  let id = 'all';
  try { id = scope ? decodeURIComponent(scope) : 'all'; } catch {}
  return { view, scope: id };
}

function writeHash(push) {
  const next = hashFor(current, getScope());
  if (location.hash === next) return;
  if (push) history.pushState(null, '', next);
  else history.replaceState(null, '', next);
}

function applyChrome() {
  const scope = getScope();
  const kind = scopeKind(scope);
  document.body.dataset.view = current;
  document.body.dataset.scopeKind = kind;
  document.body.classList.toggle('multi', isMulti());
  // inert keeps hidden hub controls out of the tab order and screen readers.
  for (const el of document.querySelectorAll('[data-host-only]')) el.inert = kind !== 'local';

  const pc = pcs.find((p) => p.id === scope);
  const crumb = document.getElementById('scope-crumb');
  if (crumb) crumb.textContent = !isMulti() ? '' : scope === 'all' ? 'All PCs' : pc ? pcName(pc) : '';
  document.getElementById('scope-back')?.classList.toggle('hidden', !isMulti() || scope === 'all');
  const titleEl = document.getElementById('view-title');
  if (titleEl) titleEl.textContent = TITLES[current];
  document.title = isMulti() && crumb?.textContent ? `${TITLES[current]} · ${crumb.textContent} · Agent PC Monitor` : 'Agent PC Monitor';
  renderScopeSelector();
}

function notify(highlight = null) {
  const detail = { tab: current, scope: getScope(), highlight };
  window.dispatchEvent(new CustomEvent('apm:tab', { detail }));
  window.dispatchEvent(new CustomEvent('apm:scope', { detail }));
  window.dispatchEvent(new Event('resize'));
}

function flash(highlight) {
  requestAnimationFrame(() => {
    const target = document.getElementById(highlight) || document.querySelector(highlight);
    if (!target) return;
    target.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    target.classList.remove('flash-focus');
    void target.offsetWidth;
    target.classList.add('flash-focus');
  });
}

export function selectTab(name, { focus = false, persist = true, highlight = null, scope = null, push = false } = {}) {
  if (name === 'pcs') { name = 'overview'; scope = scope ?? 'all'; }
  if (!TABS.includes(name)) name = 'overview';
  current = name;
  if (scope) requestedScope = scope;
  // Drilldowns into hub-only panels (runners, cleanup…) switch to the hub's scope.
  if (highlight && getScope() !== 'local' && pcs.some((p) => p.id === 'local')) {
    let target = null;
    try { target = document.getElementById(highlight) || document.querySelector(highlight); } catch {}
    if (target?.closest('[data-host-only]')) requestedScope = 'local';
  }

  for (const t of desktopTabs) {
    const on = t.dataset.tab === name;
    t.classList.toggle('active', on);
    t.setAttribute('aria-selected', on ? 'true' : 'false');
    t.tabIndex = on ? 0 : -1;
    if (on && focus) t.focus();
  }
  for (const t of mobileTabs) {
    t.classList.toggle('active', t.dataset.tab === name);
    t.setAttribute('aria-current', t.dataset.tab === name ? 'page' : 'false');
  }
  for (const p of panels) p.classList.toggle('hidden', p.dataset.panel !== name);
  applyChrome();

  if (persist) {
    store.set('tab', name);
    if (isMulti()) store.set('scope', getScope());
    writeHash(push);
  }
  document.querySelector('.content')?.scrollTo(0, 0);
  notify(highlight);
  if (highlight) flash(highlight);
}

/** Switches the PC scope, keeping the current view. Pushes history so Back returns. */
export function selectScope(scope, { view = null, push = true, focus = false, highlight = null } = {}) {
  const prev = getScope();
  selectTab(TABS.includes(view) ? view : current, { scope, highlight, push: push && scope !== prev });
  if (focus) document.querySelector(`.scope-opt[data-scope="${CSS.escape(getScope())}"]`)?.focus();
}

/** Called with every snapshot's PCs; keeps the selector current and validates scope. */
export function configurePCs(list) {
  const before = getScope();
  const first = !pcs.length;
  pcs = Array.isArray(list) ? list : [];
  applyChrome();
  if (first || before !== getScope()) {
    writeHash(false);
    notify();
  }
}

function renderScopeSelector() {
  const scope = getScope();
  const online = pcs.filter((p) => p.status === 'online').length;
  const opts = [{ id: 'all', name: 'All PCs', meta: `${online}/${pcs.length} online`, status: online === pcs.length ? 'online' : 'stale' }]
    .concat(pcs.map((p) => ({ id: p.id, name: pcName(p), meta: scopeMeta(p), status: p.status, hub: p.id === 'local' })));
  const html = isMulti() ? opts.map((o) => `<button type="button" role="radio" class="scope-opt ${o.id === 'all' ? 'all' : ''}" data-scope="${esc(o.id)}"
      aria-checked="${o.id === scope}" tabindex="${o.id === scope ? 0 : -1}">
      <i class="sdot ${esc(o.status)}" aria-hidden="true"></i><span class="scope-name">${esc(o.name)}${o.hub ? '<small> · hub</small>' : ''}</span>
      <span class="scope-meta">${esc(o.meta)}</span></button>`).join('') : '';
  if (html === lastScopeMarkup) return;
  const focused = document.activeElement?.closest?.('.scope-opt');
  const focusHost = focused?.parentElement;
  lastScopeMarkup = html;
  for (const host of scopeHosts) {
    host.innerHTML = html;
    host.classList.toggle('hidden', !html);
  }
  if (focused && focusHost) focusHost.querySelector(`.scope-opt[data-scope="${CSS.escape(focused.dataset.scope)}"]`)?.focus();
}

/* ---------- Events ---------- */

for (const t of desktopTabs) {
  t.setAttribute('aria-controls', `tab-${t.dataset.tab}`);
  t.addEventListener('click', () => selectTab(t.dataset.tab));
  t.addEventListener('keydown', (e) => {
    const i = desktopTabs.indexOf(t);
    const next = { ArrowDown: i + 1, ArrowRight: i + 1, ArrowUp: i - 1, ArrowLeft: i - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    const visible = desktopTabs.filter((tab) => !tab.classList.contains('hidden'));
    selectTab(visible[(visible.indexOf(t) + next - i + visible.length) % visible.length].dataset.tab, { focus: true });
  });
}

for (const t of mobileTabs) t.addEventListener('click', () => selectTab(t.dataset.tab));

for (const host of scopeHosts) {
  host.addEventListener('click', (e) => {
    const b = e.target.closest('.scope-opt');
    if (b) selectScope(b.dataset.scope);
  });
  host.addEventListener('keydown', (e) => {
    const b = e.target.closest('.scope-opt');
    if (!b) return;
    const opts = [...host.querySelectorAll('.scope-opt')];
    const i = opts.indexOf(b);
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
    const target = step ? opts[(i + step + opts.length) % opts.length] : e.key === 'Home' ? opts[0] : e.key === 'End' ? opts.at(-1) : null;
    if (!target) return;
    e.preventDefault();
    selectScope(target.dataset.scope);
    host.querySelector(`.scope-opt[data-scope="${CSS.escape(target.dataset.scope)}"]`)?.focus();
  });
}

document.getElementById('scope-back')?.addEventListener('click', () => selectScope('all'));

document.addEventListener('click', (e) => {
  const pick = e.target.closest?.('[data-scope-select]');
  if (pick) {
    e.preventDefault();
    selectScope(pick.dataset.scopeSelect, { view: pick.dataset.view || null, highlight: pick.dataset.highlight || null });
    return;
  }
  const a = e.target.closest?.('[data-goto]');
  if (!a) return;
  e.preventDefault();
  selectTab(a.dataset.goto, { highlight: a.dataset.highlight || null, scope: a.dataset.gotoScope || null, push: Boolean(a.dataset.gotoScope) });
});

// 0 = All PCs, [ / ] = previous / next PC. Same guards as the other single-key shortcuts.
document.addEventListener('keydown', (e) => {
  if (!isMulti() || e.metaKey || e.ctrlKey || e.altKey) return;
  const el = document.activeElement;
  if (el && (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable)) return;
  if (document.querySelector('dialog[open]')) return;
  const ids = ['all', ...pcs.map((p) => p.id)];
  const i = ids.indexOf(getScope());
  if (e.key === '0') selectScope('all');
  else if (e.key === ']') selectScope(ids[(i + 1) % ids.length]);
  else if (e.key === '[') selectScope(ids[(i - 1 + ids.length) % ids.length]);
  else return;
  e.preventDefault();
});

function applyLocation() {
  const parsed = parseHash(location.hash);
  if (!parsed) return;
  if (parsed.view === current && parsed.scope === getScope()) return;
  selectTab(parsed.view, { scope: parsed.scope, persist: false });
}
window.addEventListener('popstate', applyLocation);
window.addEventListener('hashchange', applyLocation);

const initial = parseHash(location.hash);
selectTab(initial?.view || store.get('tab') || 'overview', {
  persist: false,
  scope: initial ? initial.scope : store.get('scope') || 'all',
});
