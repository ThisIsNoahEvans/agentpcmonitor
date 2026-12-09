// Filterable, searchable, sortable Worktrees & Orphans explorer.
import { toast } from './actions.js';
import { esc, fmtBytes } from './fmt.js';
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
    meta.textContent = `${d.worktrees.length} total · ${activeCount} active${d.orphans.length ? ` · ${d.orphans.length} orphan (${fmtBytes(d.orphanBytes)})` : ''}`;
  }

  // Update Orphans pill count
  const orphBtn = document.querySelector('#wt-filter button[data-f="orphans"]');
  if (orphBtn) orphBtn.textContent = d.orphans.length ? `Orphans (${d.orphans.length})` : 'Orphans';

  if (getActiveTab() !== 'machine') return;
  const host = $('wt-table');
  if (!host) return;
  const q = query.trim().toLowerCase();

  if (filter === 'orphans') {
    const list = d.orphans.filter((o) => !q || `${o.project}/${o.name} ${o.reasons.join(' ')}`.toLowerCase().includes(q));
    if (!list.length) {
      host.innerHTML = `<div class="empty">${d.orphans.length ? 'No matching orphans' : 'No orphaned worktrees'}</div>`;
      return;
    }
    host.innerHTML = `<div class="orphan-list">${list.map((o) => {
      const copyPath = o.path || `${o.project}/${o.name}`;
      return `<div class="wt-orphan">
        <div class="wt-orphan-top">
          <span class="tag ${o.safeToRemove ? 'ok' : 'warn'}">${o.safeToRemove ? 'Safe' : 'Check'}</span>
          <b title="${esc(copyPath)}">${esc(o.project)} <span class="muted">/ ${esc(o.name)}</span></b>
          <span class="num">${fmtBytes(o.sizeBytes)}</span>
          <button type="button" class="btn ghost xs" data-copy="${esc(copyPath)}" title="Copy path">Copy</button>
        </div>
        <div class="small muted">${esc(o.reasons.join(' · '))}${o.hint ? ` — ${esc(o.hint)}` : ''}</div>
      </div>`;
    }).join('')}</div>`;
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

  const arrow = (k) => (sortKey === k ? (sortDir > 0 ? ' ↑' : ' ↓') : '');
  const th = (k, label, cls = '') =>
    `<th class="sortable ${sortKey === k ? 'sorted' : ''} ${cls}" data-sort="${k}">${label}${arrow(k)}</th>`;

  if (!list.length) {
    host.innerHTML = `<div class="empty">${d.worktrees.length ? 'No matching worktrees' : 'No worktrees'}</div>`;
    return;
  }

  const rows = list.slice(0, 80).map((w) => {
    const key = `${w.project}/${w.name}`;
    const orph = orphanKeys.has(key);
    const ports = (w.ports || []).map((p) => `<span class="port-chip">:${p}</span>`).join('');
    return `<tr class="${isBusy(w) ? '' : 'idle'}">
      <td title="${esc(key)}"><b>${esc(w.project)}</b> <span class="muted">${esc(w.name)}</span>${orph ? ' <span class="tag warn">orphan</span>' : ''}</td>
      <td class="num">${w.cpuPct ? `${w.cpuPct.toFixed(1)}%` : '—'}</td>
      <td class="num">${w.rssBytes ? fmtBytes(w.rssBytes) : '—'}</td>
      <td class="num">${w.sizeBytes == null ? '<span class="faint">…</span>' : fmtBytes(w.sizeBytes)}</td>
      <td>${ports || '<span class="faint">—</span>'}</td>
    </tr>`;
  }).join('');

  host.innerHTML = `<table><thead><tr>${th('name', 'Worktree')}${th('cpu', 'CPU', 'num')}${th('ram', 'RAM', 'num')}${th('disk', 'Disk', 'num')}<th>Ports</th></tr></thead><tbody>${rows}</tbody></table>`;
}

$('wt-filter')?.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-f]');
  if (!b) return;
  filter = b.dataset.f;
  for (const el of document.querySelectorAll('#wt-filter button')) el.classList.toggle('active', el === b);
  render();
});

$('wt-search')?.addEventListener('input', (e) => {
  query = e.target.value;
  render();
});

$('wt-table')?.addEventListener('click', (e) => {
  const copy = e.target.closest('button[data-copy]');
  if (copy) {
    navigator.clipboard?.writeText(copy.dataset.copy).then(() => toast('Path copied'), () => toast('Copy failed', true));
    return;
  }
  const th = e.target.closest('th[data-sort]');
  if (!th) return;
  const k = th.dataset.sort;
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
