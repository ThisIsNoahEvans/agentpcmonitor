// Sortable, searchable Project Usage view + optional Overview usage widget.
import { esc, fmtClock, fmtTokens, setHtml, sortHead } from './fmt.js';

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
  if (p == null) return '';
  if (p === 0) return 'Level';
  return `${p > 0 ? 'Up' : 'Down'} ${Math.abs(p)}%`;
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
  el.innerHTML = `<table>${top.map((p) => `<tr><td>${esc(p.title)}</td><td class="r num">${fmtTokens(p.today.tokens)}</td><td class="r num muted">${fmtTokens(p.week.tokens)} in 7d</td></tr>`).join('')}</table>`;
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
  const amount = (label, r) => `<td class="num" data-label="${label}">${fmtTokens(r.tokens)}${r.costUsd !== null ? `<small>$${r.costUsd.toFixed(2)}</small>` : ''}</td>`;
  const th = (k, label, cls = '') => sortHead(k, label, sortKey, sortDir, cls);
  const row = (title, d, trend, chart) => `<tr><td class="lead"><b>${esc(title)}</b></td>${amount('Today', d.today)}${amount('7 days', d.week)}${hasTrend ? `<td class="num${trend ? '' : ' nil'}" data-label="Trend">${trend || '—'}</td>` : ''}<td class="spark-cell">${chart}</td></tr>`;

  setHtml(body, filtered.length ? `<table class="data usage-table">
    <thead><tr>${th('title', 'Project')}${th('today', 'Today', 'num')}${th('week', '7 days', 'num')}${hasTrend ? th('trend', 'Trend', 'num') : ''}<th class="num">Daily</th></tr></thead>
    <tbody>${filtered.map((p) => row(p.title, p, trendHtml(p.trendPct), spark(p.daily))).join('')}</tbody>
    <tfoot>${row('All projects', u.total, '', spark(u.dailyTotals.slice(7)))}</tfoot>
  </table><p class="note">Tokens count input, output and cache writes.</p>` : '<div class="empty">No projects match this search</div>');
}

$('usage-search')?.addEventListener('input', (e) => {
  query = e.target.value;
  renderUsage();
});

$('usage-body')?.addEventListener('click', (e) => {
  const th = e.target.closest('[data-sort]');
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
