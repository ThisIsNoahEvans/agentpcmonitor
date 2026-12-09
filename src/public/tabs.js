// View router: syncs desktop rail, mobile bottom nav, URL hash, localStorage, and active-view notifications.

export const TABS = ['overview', 'ai', 'agents', 'machine', 'storage'];
const TITLES = {
  overview: 'Overview',
  ai: 'AI',
  agents: 'Agents',
  machine: 'Machine',
  storage: 'Storage',
};

const desktopTabs = [...document.querySelectorAll('.rail .tab')];
const mobileTabs = [...document.querySelectorAll('.mobile-nav .mtab')];
const panels = [...document.querySelectorAll('.panel')];

let current = 'overview';

function saved() {
  try { return localStorage.getItem('tab'); } catch { return null; }
}

export function getActiveTab() {
  return current;
}

export function selectTab(name, { focus = false, persist = true, highlight = null } = {}) {
  if (!TABS.includes(name)) name = 'overview';
  current = name;

  for (const t of desktopTabs) {
    const on = t.dataset.tab === name;
    t.classList.toggle('active', on);
    t.setAttribute('aria-selected', on ? 'true' : 'false');
    t.tabIndex = on ? 0 : -1;
    if (on && focus) t.focus();
  }
  for (const t of mobileTabs) {
    t.classList.toggle('active', t.dataset.tab === name);
  }
  for (const p of panels) {
    p.classList.toggle('hidden', p.dataset.panel !== name);
  }

  const titleEl = document.getElementById('view-title');
  if (titleEl) titleEl.textContent = TITLES[name] || 'Overview';

  if (persist) {
    try { localStorage.setItem('tab', name); } catch {}
    if (location.hash !== `#${name}`) history.replaceState(null, '', `#${name}`);
  }

  document.querySelector('.content')?.scrollTo(0, 0);
  window.dispatchEvent(new CustomEvent('apm:tab', { detail: { tab: name, highlight } }));
  window.dispatchEvent(new Event('resize'));

  if (highlight) {
    requestAnimationFrame(() => {
      const target = document.getElementById(highlight) || document.querySelector(highlight);
      if (!target) return;
      target.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      target.classList.remove('flash-focus');
      void target.offsetWidth;
      target.classList.add('flash-focus');
    });
  }
}

for (const t of desktopTabs) {
  t.setAttribute('aria-controls', `tab-${t.dataset.tab}`);
  t.addEventListener('click', () => selectTab(t.dataset.tab));
  t.addEventListener('keydown', (e) => {
    const i = desktopTabs.indexOf(t);
    const next = { ArrowDown: i + 1, ArrowRight: i + 1, ArrowUp: i - 1, ArrowLeft: i - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    selectTab(desktopTabs[(next + desktopTabs.length) % desktopTabs.length].dataset.tab, { focus: true });
  });
}

for (const t of mobileTabs) {
  t.addEventListener('click', () => selectTab(t.dataset.tab));
}

document.addEventListener('click', (e) => {
  const a = e.target.closest?.('[data-goto]');
  if (!a) return;
  e.preventDefault();
  selectTab(a.dataset.goto, { highlight: a.dataset.highlight || null });
});

window.addEventListener('hashchange', () => {
  const h = location.hash.slice(1);
  if (TABS.includes(h)) selectTab(h, { persist: false });
});

selectTab(location.hash.slice(1) || saved() || 'overview');
