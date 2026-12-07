// Sidebar tabs. The selected tab lives in the URL hash and in localStorage; every panel stays
// in the DOM (hidden), so the render code that updates elements by id keeps working.
const TABS = ['overview', 'ai', 'agents', 'machine', 'storage'];
const tabs = [...document.querySelectorAll('.tab')];
const panels = [...document.querySelectorAll('.panel')];

function saved() {
  try { return localStorage.getItem('tab'); } catch { return null; }
}

function select(name, { focus = false, persist = true } = {}) {
  if (!TABS.includes(name)) name = 'overview';
  for (const t of tabs) {
    const on = t.dataset.tab === name;
    t.classList.toggle('active', on);
    t.setAttribute('aria-selected', on ? 'true' : 'false');
    t.tabIndex = on ? 0 : -1;
    if (on && focus) t.focus();
  }
  for (const p of panels) p.classList.toggle('hidden', p.dataset.panel !== name);
  if (persist) {
    try { localStorage.setItem('tab', name); } catch { /* storage unavailable */ }
    if (location.hash !== `#${name}`) history.replaceState(null, '', `#${name}`);
  }
  document.querySelector('.content')?.scrollTo(0, 0);
  window.dispatchEvent(new Event('resize'));
}

for (const t of tabs) {
  t.setAttribute('aria-controls', `tab-${t.dataset.tab}`);
  t.addEventListener('click', () => select(t.dataset.tab));
  t.addEventListener('keydown', (e) => {
    const i = tabs.indexOf(t);
    const next = { ArrowDown: i + 1, ArrowRight: i + 1, ArrowUp: i - 1, ArrowLeft: i - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    select(tabs[(next + tabs.length) % tabs.length].dataset.tab, { focus: true });
  });
}

// Pills and "Details" links carry data-goto (the pills are re-rendered, so delegate).
document.addEventListener('click', (e) => {
  const a = e.target.closest?.('[data-goto]');
  if (!a) return;
  e.preventDefault();
  select(a.dataset.goto);
});
window.addEventListener('hashchange', () => select(location.hash.slice(1), { persist: false }));

select(location.hash.slice(1) || saved() || 'overview');
