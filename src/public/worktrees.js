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
  $('wt-meta').textContent = `${d.worktrees.length} worktrees · ${d.orphans.length} orphaned (${fmtBytes(d.orphanBytes)})`;
  const rows = d.worktrees.slice(0, 40).map((w) => `<tr>
    <td>${esc(w.project)} / ${esc(w.name.slice(0, 36))}</td>
    <td class="num">${w.cpuPct.toFixed(1)}%</td><td class="num">${fmtBytes(w.rssBytes)}</td>
    <td class="num">${fmtBytes(w.sizeBytes)}</td><td>${w.ports.map((p) => `:${p}`).join(' ') || '–'}</td></tr>`).join('');
  $('wt-table').innerHTML = rows
    ? `<table><thead><tr><th>Worktree</th><th>CPU</th><th>RAM</th><th>Disk</th><th>Ports</th></tr></thead><tbody>${rows}</tbody></table>`
    : '<span class="muted">No worktrees</span>';
  $('wt-orphans').innerHTML = d.orphans.length
    ? `<div class="sub-head"><h3>Orphans (read-only)</h3></div>${d.orphans.slice(0, 20).map((o) => `<div class="wt-orphan">
        <b>${esc(o.project)} / ${esc(o.name.slice(0, 36))}</b> · ${fmtBytes(o.sizeBytes)}<br>
        ${esc(o.reasons.join('; '))}<br><b class="${o.safeToRemove ? 'safe' : 'unsafe'}">${esc(o.hint)}</b></div>`).join('')}`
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
