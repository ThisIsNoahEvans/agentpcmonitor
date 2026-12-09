// Persisted user customisation store (theme, density, units, widget layout, pins).

const STORAGE_KEY = 'apm:prefs:v2';

export const OVERVIEW_WIDGETS = [
  { id: 'ai', label: 'AI capacity', col: 'main' },
  { id: 'activity', label: 'System & agent activity', col: 'main' },
  { id: 'agents', label: 'Active agents', col: 'side' },
  { id: 'runners', label: 'GitHub runners', col: 'side' },
  { id: 'thermals', label: 'Thermals & power', col: 'side' },
  { id: 'processes', label: 'Top processes', col: 'side' },
  { id: 'storage', label: 'Storage & Docker', col: 'side' },
  { id: 'usage', label: 'Usage by project', col: 'main' },
];

export const DEFAULT_PREFS = {
  theme: 'obsidian',        // 'obsidian' | 'slate' | 'light' | 'system'
  density: 'comfortable',   // 'comfortable' | 'compact'
  tempUnit: 'C',            // 'C' | 'F'
  limitsMode: 'left',       // 'left' (headroom) | 'used'
  showCores: true,
  hideUnavailableGpu: true,
  showUntrackedAi: false,
  overviewRange: '24h',     // '24h' | '7d'
  overviewSeries: { cpu: true, mem: true, agents: true },
  pinnedAccounts: [],
  hiddenAccounts: [],
  widgets: [
    { id: 'ai', visible: true },
    { id: 'activity', visible: true },
    { id: 'agents', visible: true },
    { id: 'runners', visible: true },
    { id: 'thermals', visible: false },
    { id: 'processes', visible: false },
    { id: 'storage', visible: false },
    { id: 'usage', visible: false },
  ],
};

const THEME_COLORS = {
  obsidian: '#090b0f',
  slate: '#0b101b',
  light: '#f4f6fa',
};

const listeners = new Set();

function mergeWidgets(saved) {
  const known = new Map(OVERVIEW_WIDGETS.map((w) => [w.id, w]));
  const defaults = new Map(DEFAULT_PREFS.widgets.map((w) => [w.id, w.visible]));
  const out = [];
  const seen = new Set();
  if (Array.isArray(saved)) {
    for (const item of saved) {
      if (item && known.has(item.id) && !seen.has(item.id)) {
        seen.add(item.id);
        out.push({ id: item.id, visible: Boolean(item.visible) });
      }
    }
  }
  for (const w of OVERVIEW_WIDGETS) {
    if (!seen.has(w.id)) out.push({ id: w.id, visible: defaults.get(w.id) ?? false });
  }
  return out;
}

function loadPrefs() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return structuredClone(DEFAULT_PREFS);
    const parsed = JSON.parse(raw);
    return {
      ...structuredClone(DEFAULT_PREFS),
      ...parsed,
      overviewSeries: {
        ...DEFAULT_PREFS.overviewSeries,
        ...(parsed?.overviewSeries || {}),
      },
      pinnedAccounts: Array.isArray(parsed?.pinnedAccounts) ? parsed.pinnedAccounts.filter((x) => typeof x === 'string') : [],
      hiddenAccounts: Array.isArray(parsed?.hiddenAccounts) ? parsed.hiddenAccounts.filter((x) => typeof x === 'string') : [],
      widgets: mergeWidgets(parsed?.widgets),
    };
  } catch {
    return structuredClone(DEFAULT_PREFS);
  }
}

let prefs = loadPrefs();

function save() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // storage disabled or full
  }
}

function resolveTheme(mode) {
  if (mode === 'system') {
    return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'obsidian';
  }
  return THEME_COLORS[mode] ? mode : 'obsidian';
}

export function applyVisualPrefs() {
  const root = document.documentElement;
  const resolved = resolveTheme(prefs.theme);
  root.dataset.theme = resolved;
  root.dataset.density = prefs.density === 'compact' ? 'compact' : 'comfortable';
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', THEME_COLORS[resolved] || THEME_COLORS.obsidian);
}

function emit(changedKey = '*') {
  applyVisualPrefs();
  save();
  for (const fn of listeners) {
    try { fn(prefs, changedKey); } catch {}
  }
}

export function getPrefs() {
  return prefs;
}

export function subscribePrefs(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function setPref(key, value) {
  if (prefs[key] === value) return;
  prefs = { ...prefs, [key]: value };
  emit(key);
}

export function setOverviewSeries(key, enabled) {
  prefs = { ...prefs, overviewSeries: { ...prefs.overviewSeries, [key]: Boolean(enabled) } };
  emit('overviewSeries');
}

export function toggleWidget(id) {
  prefs = {
    ...prefs,
    widgets: prefs.widgets.map((w) => (w.id === id ? { ...w, visible: !w.visible } : w)),
  };
  emit('widgets');
}

export function moveWidget(id, delta) {
  const list = [...prefs.widgets];
  const idx = list.findIndex((w) => w.id === id);
  if (idx === -1) return;
  const target = idx + delta;
  if (target < 0 || target >= list.length) return;
  const [item] = list.splice(idx, 1);
  list.splice(target, 0, item);
  prefs = { ...prefs, widgets: list };
  emit('widgets');
}

export function reorderWidget(fromId, toId) {
  if (!fromId || !toId || fromId === toId) return;
  const list = [...prefs.widgets];
  const from = list.findIndex((w) => w.id === fromId);
  const to = list.findIndex((w) => w.id === toId);
  if (from === -1 || to === -1) return;
  const [item] = list.splice(from, 1);
  list.splice(to, 0, item);
  prefs = { ...prefs, widgets: list };
  emit('widgets');
}

export function togglePinAccount(id) {
  const set = new Set(prefs.pinnedAccounts);
  if (set.has(id)) set.delete(id);
  else set.add(id);
  prefs = { ...prefs, pinnedAccounts: [...set] };
  emit('pinnedAccounts');
}

export function toggleHideAccount(id) {
  const set = new Set(prefs.hiddenAccounts);
  if (set.has(id)) set.delete(id);
  else set.add(id);
  prefs = { ...prefs, hiddenAccounts: [...set] };
  emit('hiddenAccounts');
}

export function resetPrefs() {
  prefs = structuredClone(DEFAULT_PREFS);
  emit('reset');
}

// React to OS light/dark changes when theme === 'system'
window.matchMedia?.('(prefers-color-scheme: light)').addEventListener?.('change', () => {
  if (prefs.theme === 'system') applyVisualPrefs();
});

applyVisualPrefs();
