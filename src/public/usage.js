// Sortable, searchable Project Usage view + optional Overview usage widget.
import { esc, fmtClock, fmtTokens } from './fmt.js';

const $ = (id) => document.getElementById(id);

let latest = null;
let sortKey = 'week'; // 'title' | 'today' | 'week' | 'trend'
let sortDir = -1;
let query = '';

function spark(values) {
  const max = Math.max(...values, 1);
  const w = 64;
  const h = 18;
  const step = w / Math.max(1, values.length - 1);
  const pts = values.map((v, i) => `${(i * step).toFixed(1)},${(h - 2 - (v / max) * (h - 4)).toFixed(1)}`).join(' ');
  const tip = values.map((v, i) => `D-${values.length - 1 - i}: ${fmtTokens(v)}`).join(' · ');
  return `<svg viewBox="0 0 ${w} ${h}" aria-hidden="true"><title>${esc(tip)}</title><polyline points="${pts}" fill="none" stroke="var(--cpu)" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/></svg>`;
}

function trendHtml(p) {
  if (p == null) return '<span class="sub">—</span>';
  if (p === 0) return '<span class="sub">0%</span>';
  return `<span class="${p > 0 ? 'up' : 'down'}">${p > 0 ? '▲' : '▼'} ${Math.abs(p)}%</span>`;
}

function sortProjects(list) {
  return [...list].sort((a, b) => {
    let cmp = 0;
    if (sortKey === 'title') cmp = a.title.localeCompare(b.title);
    else if (sortKey === 'today') cmp = (a.today?.tokens || 0) - (b.today?.tokens || 0);
    else if (sortKey === 'trend') cmp = (a.trendPct ?? -9999) - (b.trendPct ?? -9999);
    else cmp = (a.week?.tokens || 0) - (b.week?.tokens || 0);
    return cmp * sortDir || (b.week?.tokens || 0) - (a.week?.tokens || 0);
  });
}

function renderOverviewWidget(u) {
  const el = $('ov-usage');
  if (!el || !el.offsetParent) return;
  const meta = $('ov-usage-meta');
  if (!u?.total || !u.projects?.length) {
    if (meta) meta.textContent = '';
    el.innerHTML = '<div class="empty">No recent usage</div>';
    return;
  }
  if (meta) meta.textContent = `${fmtTokens(u.total.today.tokens)} today · ${fmtTokens(u.total.week.tokens)} 7d`;
  const top = [...u.projects].sort((a, b) => b.week.tokens - a.week.tokens).slice(0, 6);
  el.innerHTML = `<table>${top.map((p) => `<tr><td>${esc(p.title)}</td><td class="r num">${fmtTokens(p.today.tokens)}</td><td class="r num muted">${fmtTokens(p.week.tokens)} 7d</td></tr>`).join('')}</table>`;
}

export function renderUsage(u = latest) {
  if (!u) return;
  latest = u;
  renderOverviewWidget(u);

  const body = $('usage-body');
  if (!body) return;
  if (!u.total) {
    $('usage-meta').textContent = u.refreshing ? 'Scanning…' : '';
    body.innerHTML = `<div class="empty">${u.refreshing ? 'Scanning logs…' : 'No usage data'}</div>`;
    return;
  }
  const meta = $('usage-meta');
  meta.textContent = `${u.projects.length} projects · ${fmtClock(u.updatedAt)}`;
  meta.title = u.source || '';
  if (!u.projects.length) {
    body.innerHTML = '<div class="empty">No usage in the last 30d</div>';
    return;
  }

  const q = query.trim().toLowerCase();
  const filtered = sortProjects(q ? u.projects.filter((p) => p.title.toLowerCase().includes(q)) : u.projects);
  const hasTrend = u.projects.some((p) => p.trendPct != null);
  const cell = (r) => `${fmtTokens(r.tokens)}${r.costUsd !== null ? `<div class="sub">$${r.costUsd.toFixed(2)}</div>` : ''}`;
  const arrow = (k) => (sortKey === k ? (sortDir > 0 ? ' ↑' : ' ↓') : '');
  const th = (k, label, extraCls = '') =>
    `<th class="sortable ${sortKey === k ? 'sorted' : ''} ${extraCls}" data-sort="${k}">${label}${arrow(k)}</th>`;

  const row = (title, d, t, extra = '', cls = '') =>
    `<tr class="${cls}"><td title="${esc(title)}">${esc(title)}</td><td>${cell(d.today)}</td><td>${cell(d.week)}</td>${hasTrend ? `<td class="hide-sm">${t === undefined ? '' : trendHtml(t)}</td>` : ''}<td class="hide-sm">${extra}</td></tr>`;

  const rows = filtered.map((p) => row(p.title, p, p.trendPct, spark(p.daily))).join('');

  body.innerHTML = `<table class="usage-table" title="Input + output + cache writes">
    <thead><tr>${th('title', 'Project')}${th('today', 'Today')}${th('week', '7 days')}${hasTrend ? th('trend', 'Trend', 'hide-sm') : ''}<th class="hide-sm">7d</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="5" class="empty">No matching projects</td></tr>'}</tbody>
    <tfoot>${row('Total', u.total, undefined, spark(u.dailyTotals.slice(7)), 'total')}</tfoot>
  </table>`;
}

$('usage-search')?.addEventListener('input', (e) => {
  query = e.target.value;
  renderUsage();
});

$('usage-body')?.addEventListener('click', (e) => {
  const th = e.target.closest('th[data-sort]');
  if (!th) return;
  const k = th.dataset.sort;
  if (sortKey === k) sortDir *= -1;
  else { sortKey = k; sortDir = k === 'title' ? 1 : -1; }
  renderUsage();
});

window.addEventListener('apm:tab', () => renderUsage());
window.addEventListener('apm:widgets', () => renderUsage());

async function load() {
  try {
    const res = await fetch('/api/usage');
    if (res.ok) renderUsage(await res.json());
  } catch {}
}

load();
setInterval(() => { if (!document.hidden) load(); }, 60_000);
setTimeout(load, 8_000);
