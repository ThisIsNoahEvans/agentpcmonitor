// Customize drawer (theme, density, display prefs, widget order/visibility)
// + Command Palette (Cmd/Ctrl+K, /) + global keyboard shortcuts.
import { openAlerts } from './alerts.js';
import { getSnapshot, inspectAccount, inspectHost, isPaused, refreshLimitsAction, rescanStorageAction, runCleanupAction, togglePause } from './app.js';
import { esc, icon } from './fmt.js';
import { openHistory } from './history.js';
import {
  getPrefs, moveWidget, OVERVIEW_WIDGETS, reorderWidget, resetPrefs, setPref,
  subscribePrefs, toggleHideAccount, toggleWidget,
} from './prefs.js';
import { getActiveTab, isMulti, selectTab, SUBS, TABS } from './tabs.js';
import { getWorktreesData } from './worktrees.js';

const $ = (id) => document.getElementById(id);

const THEMES = [
  { id: 'obsidian', label: 'Obsidian', bg: 'linear-gradient(90deg,#111213 50%,#242629 50%)' },
  { id: 'slate', label: 'Slate', bg: 'linear-gradient(90deg,#0d131c 50%,#1f2938 50%)' },
  { id: 'light', label: 'Light', bg: 'linear-gradient(90deg,#f3f4f4 50%,#ffffff 50%)' },
  { id: 'system', label: 'System', bg: 'linear-gradient(90deg,#111213 50%,#f3f4f4 50%)' },
];

const WIDGET_LABELS = Object.fromEntries(OVERVIEW_WIDGETS.map((w) => [w.id, w.label]));

const custSheet = $('customize-sheet');
let dragWidgetId = null;

function renderCustomize() {
  const body = $('customize-body');
  if (!body) return;
  const p = getPrefs();

  const themeCards = THEMES.map((t) => `
    <button type="button" aria-pressed="${p.theme === t.id}" class="theme-card ${p.theme === t.id ? 'active' : ''}" data-set-theme="${t.id}">
      <span class="theme-swatch" style="background:${t.bg}"></span>
      <span>${t.label}</span>
    </button>`).join('');

  const widgetItems = p.widgets.map((w, i) => `
    <div class="w-item" draggable="true" data-wid="${esc(w.id)}">
      <span class="w-drag" title="Drag to reorder" aria-hidden="true">${icon('grip')}</span>
      <label for="wtog-${esc(w.id)}">${esc(WIDGET_LABELS[w.id] || w.id)}</label>
      <div class="w-move">
        <button type="button" class="icon-btn" data-wmove="${esc(w.id)}" data-dir="-1" ${i === 0 ? 'disabled' : ''} aria-label="Move ${esc(WIDGET_LABELS[w.id] || w.id)} up">${icon('up')}</button>
        <button type="button" class="icon-btn" data-wmove="${esc(w.id)}" data-dir="1" ${i === p.widgets.length - 1 ? 'disabled' : ''} aria-label="Move ${esc(WIDGET_LABELS[w.id] || w.id)} down">${icon('down')}</button>
      </div>
      <input type="checkbox" id="wtog-${esc(w.id)}" class="switch" data-wtog="${esc(w.id)}" ${w.visible ? 'checked' : ''}>
    </div>`).join('');

  const hiddenSection = p.hiddenAccounts.length
    ? `<div class="cust-section">
        <h3>Hidden from Overview</h3>
        <div class="pill-bar">${p.hiddenAccounts.map((id) => {
          const acct = getSnapshot()?.limits?.accounts?.find((a) => a.id === id);
          return `<button type="button" class="pill" data-unhide-acct="${esc(id)}">Show ${esc(acct?.label || id)}</button>`;
        }).join('')}</div>
      </div>`
    : '';

  body.innerHTML = `
    <div class="cust-section">
      <h3>Theme</h3>
      <div class="theme-grid">${themeCards}</div>
    </div>

    <div class="cust-section">
      <h3>Layout and units</h3>
      <div class="setting-block">
        <div class="setting-row">
          <span class="small">Density</span>
          <div class="seg">
            <button type="button" data-pref="density" data-val="comfortable" aria-pressed="${p.density === 'comfortable'}" class="${p.density === 'comfortable' ? 'active' : ''}">Comfortable</button>
            <button type="button" data-pref="density" data-val="compact" aria-pressed="${p.density === 'compact'}" class="${p.density === 'compact' ? 'active' : ''}">Compact</button>
          </div>
        </div>
        <div class="setting-row">
          <span class="small">AI allowance shown as</span>
          <div class="seg">
            <button type="button" data-pref="limitsMode" data-val="left" aria-pressed="${p.limitsMode === 'left'}" class="${p.limitsMode === 'left' ? 'active' : ''}">Left</button>
            <button type="button" data-pref="limitsMode" data-val="used" aria-pressed="${p.limitsMode === 'used'}" class="${p.limitsMode === 'used' ? 'active' : ''}">Used</button>
          </div>
        </div>
        <div class="setting-row">
          <span class="small">Temperature</span>
          <div class="seg">
            <button type="button" data-pref="tempUnit" data-val="C" aria-pressed="${p.tempUnit === 'C'}" class="${p.tempUnit === 'C' ? 'active' : ''}">°C</button>
            <button type="button" data-pref="tempUnit" data-val="F" aria-pressed="${p.tempUnit === 'F'}" class="${p.tempUnit === 'F' ? 'active' : ''}">°F</button>
          </div>
        </div>
      </div>
    </div>

    <div class="cust-section">
      <h3>Metrics</h3>
      <div class="setting-block">
        <label class="setting-row">
          <span class="small">Show each CPU core</span>
          <input type="checkbox" class="switch" data-bool="showCores" ${p.showCores ? 'checked' : ''}>
        </label>
        <label class="setting-row">
          <span class="small">Hide GPU when unavailable</span>
          <input type="checkbox" class="switch" data-bool="hideUnavailableGpu" ${p.hideUnavailableGpu ? 'checked' : ''}>
        </label>
        <label class="setting-row">
          <span class="small">Show untracked AI providers</span>
          <input type="checkbox" class="switch" data-bool="showUntrackedAi" ${p.showUntrackedAi ? 'checked' : ''}>
        </label>
      </div>
    </div>

    <div class="cust-section">
      <h3>Overview widgets</h3>
      <div class="widget-list" id="widget-list">${widgetItems}</div>
    </div>

    ${hiddenSection}
  `;
}

export function openCustomize() {
  if (!custSheet) return;
  renderCustomize();
  if (!custSheet.open) custSheet.showModal();
}

$('btn-customize')?.addEventListener('click', openCustomize);
$('btn-top-customize')?.addEventListener('click', openCustomize);
$('btn-customize-close')?.addEventListener('click', () => custSheet?.close());
$('btn-customize-reset')?.addEventListener('click', () => resetPrefs());
custSheet?.addEventListener('click', (e) => { if (e.target === custSheet) custSheet.close(); });

$('customize-body')?.addEventListener('click', (e) => {
  const themeBtn = e.target.closest('[data-set-theme]');
  if (themeBtn) return setPref('theme', themeBtn.dataset.setTheme);

  const prefBtn = e.target.closest('[data-pref]');
  if (prefBtn) return setPref(prefBtn.dataset.pref, prefBtn.dataset.val);

  const moveBtn = e.target.closest('[data-wmove]');
  if (moveBtn) return moveWidget(moveBtn.dataset.wmove, Number(moveBtn.dataset.dir));

  const unhideBtn = e.target.closest('[data-unhide-acct]');
  if (unhideBtn) return toggleHideAccount(unhideBtn.dataset.unhideAcct);
});

$('customize-body')?.addEventListener('change', (e) => {
  const input = e.target;
  if (input.dataset.bool) setPref(input.dataset.bool, input.checked);
  else if (input.dataset.wtog) toggleWidget(input.dataset.wtog);
});

// Drag-and-drop widget reordering
$('customize-body')?.addEventListener('dragstart', (e) => {
  const item = e.target.closest('.w-item');
  if (!item) return;
  dragWidgetId = item.dataset.wid;
  item.classList.add('dragging');
  e.dataTransfer.effectAllowed = 'move';
});
$('customize-body')?.addEventListener('dragend', () => {
  dragWidgetId = null;
  for (const el of document.querySelectorAll('.w-item.dragging')) el.classList.remove('dragging');
});
$('customize-body')?.addEventListener('dragover', (e) => {
  if (dragWidgetId && e.target.closest('.w-item')) e.preventDefault();
});
$('customize-body')?.addEventListener('drop', (e) => {
  const target = e.target.closest('.w-item');
  if (!dragWidgetId || !target) return;
  e.preventDefault();
  reorderWidget(dragWidgetId, target.dataset.wid);
  dragWidgetId = null;
});

subscribePrefs(() => {
  if (custSheet?.open) renderCustomize();
});

/* ---------- Command Palette (Cmd/Ctrl+K or /) ---------- */

const cmdDlg = $('cmd-dialog');
const cmdInput = $('cmd-input');
const cmdList = $('cmd-list');
let cmdItems = [];
let cmdSel = 0;

function buildCommands() {
  const items = [];
  const add = (label, cat, run, keywords = '') => items.push({ label, cat, run, keywords: `${label} ${cat} ${keywords}`.toLowerCase() });

  // Views
  if (TABS.includes('pcs')) add('All PCs', 'View · 6', () => selectTab('pcs'), 'compare computers');
  add('Overview', 'View · 1', () => selectTab('overview'), 'home dashboard');
  add('AI accounts and usage', 'View · 2', () => selectTab('ai'), 'limits tokens projects');
  add('Agents', 'View · 3', () => selectTab('agents'), 't3code threads runs');
  add('Machine', 'View · 4', () => selectTab('machine'), 'processes sensors cpu');
  add('Storage', 'View · 5', () => selectTab('storage'), 'disks smart cleanup');

  // Sections inside views
  for (const view of TABS) {
    const name = view === 'ai' ? 'AI' : view[0].toUpperCase() + view.slice(1);
    for (const s of (SUBS[view] || []).slice(1)) {
      // Sections that exist in one scope only switch to it.
      if (s.on?.[0] === 'all' && !isMulti()) continue;
      add(s.label, `Section · ${name}`, () => selectTab(view, { sub: s.id, scope: s.on ? s.on[0] : null, push: true }), s.id);
    }
  }

  // History
  add('CPU history', 'Chart', () => openHistory('m-cpu'), 'temp usage');
  add('Memory and swap history', 'Chart', () => openHistory('m-mem'), 'ram');
  add('GPU history', 'Chart', () => openHistory('m-gpu'), 'vram temp');
  add('Disk and network history', 'Chart', () => openHistory('m-disk'), 'rx tx read write');

  // Actions & Settings
  add(isPaused() ? 'Resume live updates' : 'Pause live updates', 'Action · P', () => togglePause(), 'stream freeze');
  add('Current issues', 'Action · A', () => openAlerts('now'), 'alerts attention');
  add('Alert history', 'Action', () => openAlerts('activity'), 'notifications push');
  add('Alert settings and thresholds', 'Action', () => openAlerts('settings'), 'quiet snooze');
  add('Customize', 'Action · ,', () => openCustomize(), 'theme density layout widgets');
  add('Hub system details', 'Info', () => inspectHost(), 'ip kernel uptime');
  add('Refresh AI limits', 'Action', () => refreshLimitsAction(), 'limits poll');
  add('Rescan storage', 'Action', () => rescanStorageAction(), 'du sizes');
  add('Preview storage cleanup', 'Action', () => runCleanupAction(true), 'cleanup dry run');
  add(`Switch to ${getPrefs().density === 'compact' ? 'comfortable' : 'compact'} density`, 'Theme', () =>
    setPref('density', getPrefs().density === 'compact' ? 'comfortable' : 'compact'), 'compact');
  for (const t of THEMES) {
    add(`Theme: ${t.label}`, 'Theme', () => setPref('theme', t.id), 'dark light appearance');
  }

  // Live entities
  const snap = getSnapshot();
  for (const a of snap?.limits?.accounts || []) {
    add(a.label, `AI · ${a.provider}`, () => inspectAccount(a.id), `${a.provider} ${a.plan || ''}`);
  }
  for (const r of snap?.runners?.runners || []) {
    add(r.name, `Runner · ${r.busy ? 'busy' : r.service.active ? 'idle' : 'down'}`, () => selectTab('machine', { highlight: 'runners-grid' }), r.repo || '');
  }
  for (const w of (getWorktreesData()?.worktrees || []).slice(0, 20)) {
    add(`${w.project} / ${w.name}`, 'Worktree', () => selectTab('machine', { highlight: 'worktrees-card' }), (w.ports || []).join(' '));
  }

  return items;
}

function renderCmdList() {
  const q = (cmdInput?.value || '').trim().toLowerCase();
  const terms = q ? q.split(/\s+/) : [];
  const matches = buildCommands().filter((item) => terms.every((t) => item.keywords.includes(t))).slice(0, 14);
  cmdItems = matches;
  if (cmdSel >= cmdItems.length) cmdSel = Math.max(0, cmdItems.length - 1);

  cmdList.innerHTML = matches.length
    ? matches.map((m, i) => `<button type="button" class="cmd-item ${i === cmdSel ? 'selected' : ''}" data-cmd-idx="${i}" role="option" aria-selected="${i === cmdSel}">
        <span>${esc(m.label)}</span><span class="cmd-cat">${esc(m.cat)}</span>
      </button>`).join('')
    : '<div class="empty">No matches</div>';
}

export function openCmdPalette() {
  if (!cmdDlg) return;
  cmdSel = 0;
  cmdInput.value = '';
  renderCmdList();
  if (!cmdDlg.open) cmdDlg.showModal();
  cmdInput.focus();
}

function runCmdIndex(idx) {
  const item = cmdItems[idx];
  if (!item) return;
  cmdDlg?.close();
  item.run();
}

$('btn-cmd')?.addEventListener('click', openCmdPalette);
$('btn-top-cmd')?.addEventListener('click', openCmdPalette);
cmdDlg?.addEventListener('click', (e) => { if (e.target === cmdDlg) cmdDlg.close(); });
cmdInput?.addEventListener('input', () => { cmdSel = 0; renderCmdList(); });
cmdList?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-cmd-idx]');
  if (btn) runCmdIndex(Number(btn.dataset.cmdIdx));
});
cmdInput?.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    cmdSel = Math.min(cmdItems.length - 1, cmdSel + 1);
    renderCmdList();
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    cmdSel = Math.max(0, cmdSel - 1);
    renderCmdList();
  } else if (e.key === 'Enter') {
    e.preventDefault();
    runCmdIndex(cmdSel);
  }
});

/* ---------- Global Keyboard Shortcuts ---------- */

document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (cmdDlg?.open) cmdDlg.close();
    else openCmdPalette();
    return;
  }

  // Ignore single-key shortcuts when typing or when a dialog is already open
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.activeElement?.isContentEditable) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (document.querySelector('dialog[open]')) return;

  if (e.key === '/') {
    e.preventDefault();
    openCmdPalette();
  } else if (e.key >= '1' && e.key <= String(TABS.length)) {
    selectTab(TABS[Number(e.key) - 1]);
  } else if (e.key.toLowerCase() === 'p') {
    togglePause();
  } else if (e.key.toLowerCase() === 'a') {
    openAlerts('now');
  } else if (e.key === ',') {
    e.preventDefault();
    openCustomize();
  } else if (e.key.toLowerCase() === 'r') {
    const tab = getActiveTab();
    if (tab === 'ai') refreshLimitsAction();
    else if (tab === 'storage') rescanStorageAction();
  }
});
