// Worktrees card: per-worktree CPU/RAM/disk/ports and a read-only orphan list.
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function fmtBytes(b) {
  if (b == null) return '…';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = b;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${u[i]}`;
}

function render(d) {
  $('wt-meta').textContent = `${d.worktrees.length} worktrees · ${d.orphans.length} orphaned${d.orphans.length ? ` (${fmtBytes(d.orphanBytes)})` : ''}`;
  const busy = (w) => w.cpuPct > 0 || w.rssBytes > 0 || w.ports.length;
  // Worktrees with something running first, then by size.
  const list = [...d.worktrees].sort((a, b) => busy(b) - busy(a) || (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0));
  const rows = list.slice(0, 60).map((w) => `<tr class="${busy(w) ? '' : 'idle'}">
    <td title="${esc(`${w.project} / ${w.name}`)}"><b>${esc(w.project)}</b> <span>${esc(w.name)}</span></td>
    <td class="num">${w.cpuPct ? `${w.cpuPct.toFixed(1)}%` : '–'}</td><td class="num">${w.rssBytes ? fmtBytes(w.rssBytes) : '–'}</td>
    <td class="num">${w.sizeBytes == null ? '<span class="faint" title="Measuring">…</span>' : fmtBytes(w.sizeBytes)}</td><td>${w.ports.map((p) => `:${p}`).join(' ') || ''}</td></tr>`).join('');
  $('wt-table').innerHTML = rows
    ? `<table><thead><tr><th>Worktree</th><th class="num">CPU</th><th class="num">RAM</th><th class="num">Disk</th><th>Ports</th></tr></thead><tbody>${rows}</tbody></table>`
    : '<span class="muted">No worktrees</span>';
  const box = $('wt-orphans');
  const open = box.querySelector('details')?.open;
  box.innerHTML = d.orphans.length
    ? `<details${open ? ' open' : ''}><summary>${d.orphans.length} orphaned worktree${d.orphans.length > 1 ? 's' : ''} · ${fmtBytes(d.orphanBytes)} <span class="faint">(read-only)</span></summary><div class="orphans">${d.orphans.slice(0, 20).map((o) => `<div class="wt-orphan">
        <b>${esc(o.project)} / ${esc(o.name)}</b> · ${fmtBytes(o.sizeBytes)}<br>
        <span class="muted">${esc(o.reasons.join('; '))}</span><br><b class="${o.safeToRemove ? 'safe' : 'unsafe'}">${esc(o.hint)}</b></div>`).join('')}</div></details>`
    : '';
}

async function tick() {
  try {
    const res = await fetch('/api/worktrees');
    if (res.ok) render(await res.json());
  } catch {}
}
tick();
setInterval(() => { if (!document.hidden) tick(); }, 15_000);
