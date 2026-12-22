// Filterable, searchable, sortable Worktrees & Orphans explorer.
import { toast } from './actions.js';
import { openInspector } from './app.js';
import { esc, fmtBytes, opens, press, setHtml, sortHead } from './fmt.js';
import { getActiveTab } from './tabs.js';

const $ = (id) => document.getElementById(id);

let latest = null;
let filter = 'all'; // 'all' | 'active' | 'orphans'
let query = '';
let sortKey = 'activity'; // 'name' | 'cpu' | 'ram' | 'disk' | 'activity'
let sortDir = -1;

const isBusy = (w) => w.cpuPct > 0 || w.rssBytes > 0 || (w.ports?.length || 0) > 0;

export function getWorktreesData() {
  return latest;
}

function render(d = latest) {
  if (!d) return;
  latest = d;

  const meta = $('wt-meta');
  if (meta) {
    const activeCount = d.worktrees.filter(isBusy).length;
    meta.textContent = `${d.worktrees.length} total · ${activeCount} active${d.orphans.length ? ` · ${d.orphans.length} orphaned${d.orphanBytes ? ` (${fmtBytes(d.orphanBytes)})` : ''}` : ''}`;
  }

  // Update Orphans pill count
  const orphBtn = document.querySelector('#wt-filter button[data-f="orphans"]');
  if (orphBtn) orphBtn.innerHTML = `Orphans<span class="n num">${d.orphans.length}</span>`;

  if (getActiveTab() !== 'machine') return;
  const host = $('wt-table');
  if (!host) return;
  const q = query.trim().toLowerCase();

  if (filter === 'orphans') {
    const list = d.orphans.filter((o) => !q || `${o.project}/${o.name} ${o.reasons.join(' ')}`.toLowerCase().includes(q));
    setHtml(host, list.length ? `<div class="rows">${list.map((o) => {
      const copyPath = o.path || `${o.project}/${o.name}`;
      return `<div class="wt-orphan">
        <div class="wt-main"><b>${esc(o.project)} <span class="muted">${esc(o.name)}</span></b>
          <small>${esc([...o.reasons, o.hint].filter(Boolean).join(' · '))}</small></div>
        <span class="tag ${o.safeToRemove ? 'ok' : 'warn'}">${o.safeToRemove ? 'Safe to remove' : 'Check first'}</span>
        <span class="num">${o.sizeBytes == null ? 'Measuring' : fmtBytes(o.sizeBytes)}</span>
        <button type="button" class="btn" data-copy="${esc(copyPath)}" data-k="copy-${esc(copyPath)}">Copy path</button>
      </div>`;
    }).join('')}</div>` : `<div class="empty">${d.orphans.length ? 'No orphans match this search' : 'No orphaned worktrees'}</div>`);
    return;
  }

  const orphanKeys = new Set(d.orphans.map((o) => `${o.project}/${o.name}`));
  let list = d.worktrees.filter((w) => {
    if (filter === 'active' && !isBusy(w)) return false;
    if (q && !`${w.project} ${w.name} ${(w.ports || []).join(' ')}`.toLowerCase().includes(q)) return false;
    return true;
  });

  list = [...list].sort((a, b) => {
    let cmp = 0;
    if (sortKey === 'name') cmp = `${a.project}/${a.name}`.localeCompare(`${b.project}/${b.name}`);
    else if (sortKey === 'cpu') cmp = (a.cpuPct || 0) - (b.cpuPct || 0);
    else if (sortKey === 'ram') cmp = (a.rssBytes || 0) - (b.rssBytes || 0);
    else if (sortKey === 'disk') cmp = (a.sizeBytes ?? -1) - (b.sizeBytes ?? -1);
    else cmp = Number(isBusy(a)) - Number(isBusy(b)) || (a.cpuPct || 0) - (b.cpuPct || 0) || (a.sizeBytes ?? 0) - (b.sizeBytes ?? 0);
    return cmp * sortDir;
  });

  if (!list.length) {
    setHtml(host, `<div class="empty">${d.worktrees.length ? 'No worktrees match this filter' : 'No worktrees found'}</div>`);
    return;
  }

  const th = (k, label, cls = '') => sortHead(k, label, sortKey, sortDir, cls);
  const cell = (label, text) => `<td class="num${text ? '' : ' nil'}" data-label="${label}">${text || '—'}</td>`;
  const rows = list.slice(0, 80).map((w) => {
    const key = `${w.project}/${w.name}`;
    return `<tr data-wt="${esc(key)}" ${opens(`wt-${key}`)}>
      <td class="lead"><b>${esc(w.project)}</b><small>${esc(w.name)}</small>${orphanKeys.has(key) ? '<span class="tag warn">Orphaned</span>' : ''}</td>
      ${cell('CPU', w.cpuPct ? `${w.cpuPct.toFixed(1)}%` : '')}
      ${cell('RAM', w.rssBytes ? fmtBytes(w.rssBytes) : '')}
      ${cell('Disk', w.sizeBytes == null ? '' : fmtBytes(w.sizeBytes))}
      ${cell('Ports', (w.ports || []).join(', '))}
    </tr>`;
  }).join('');

  setHtml(host, `<table class="data"><thead><tr>${th('name', 'Worktree')}${th('cpu', 'CPU', 'num')}${th('ram', 'RAM', 'num')}${th('disk', 'Disk', 'num')}<th class="num">Ports</th></tr></thead><tbody>${rows}</tbody></table>${list.length > 80 ? `<p class="note">Showing 80 of ${list.length}. Search to narrow the list.</p>` : ''}`);
}

function inspectWorktree(key) {
  const w = latest?.worktrees.find((x) => `${x.project}/${x.name}` === key);
  if (!w) return;
  const o = latest.orphans.find((x) => `${x.project}/${x.name}` === key);
  const row = (label, value) => (value == null || value === '' ? '' : `<div class="kv"><span>${label}</span><b class="num">${esc(value)}</b></div>`);
  openInspector(w.name, `
    <div class="kv-grid">
      ${row('Project', w.project)}
      ${row('Branch', w.branch)}
      ${row('CPU', `${(w.cpuPct || 0).toFixed(1)}%`)}
      ${row('RAM', fmtBytes(w.rssBytes || 0))}
      ${row('Disk', w.sizeBytes == null ? 'Measuring' : fmtBytes(w.sizeBytes))}
      ${row('Ports', w.ports?.length ? w.ports.join(', ') : 'None')}
      ${row('Uncommitted changes', w.clean == null ? '' : w.clean ? 'None' : 'Yes')}
      ${row('Unpushed commits', w.unpushed)}
      ${row('Last used', w.ageDays == null ? '' : w.ageDays < 1 ? 'Today' : `${Math.round(w.ageDays)} days ago`)}
    </div>
    ${o ? `<div class="banner warn">${esc([...o.reasons, o.hint].filter(Boolean).join(' · '))}</div>` : ''}
    <div class="btns"><button type="button" class="btn" data-copy="${esc(w.path || w.name)}">Copy ${w.path ? 'path' : 'name'}</button></div>`);
}

const copyText = (text) => navigator.clipboard?.writeText(text).then(() => toast('Copied'), () => toast('Copy failed', true));
document.getElementById('inspector-body')?.addEventListener('click', (e) => {
  const copy = e.target.closest('button[data-copy]');
  if (copy) copyText(copy.dataset.copy);
});

$('wt-filter')?.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-f]');
  if (!b) return;
  filter = b.dataset.f;
  for (const el of document.querySelectorAll('#wt-filter button')) press(el, el === b);
  render();
});

$('wt-search')?.addEventListener('input', (e) => {
  query = e.target.value;
  render();
});

$('wt-table')?.addEventListener('click', (e) => {
  const copy = e.target.closest('button[data-copy]');
  if (copy) return copyText(copy.dataset.copy);
  const sort = e.target.closest('[data-sort]');
  if (!sort) {
    const row = e.target.closest('[data-wt]');
    if (row) inspectWorktree(row.dataset.wt);
    return;
  }
  const k = sort.dataset.sort;
  if (sortKey === k) sortDir *= -1;
  else { sortKey = k; sortDir = k === 'name' ? 1 : -1; }
  render();
});

window.addEventListener('apm:tab', (e) => {
  if (e.detail?.tab === 'machine') render();
});

async function tick() {
  try {
    const res = await fetch('/api/worktrees');
    if (res.ok) render(await res.json());
  } catch {}
}

tick();
setInterval(() => { if (!document.hidden) tick(); }, 15_000);
