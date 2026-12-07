// "Usage by project" card. Polls /api/usage itself (the data refreshes about once
// a minute), so it stays out of the 2-second telemetry stream.
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const fmtTokens = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));

function spark(values) {
  const max = Math.max(...values, 1);
  const w = 70, h = 22, step = w / (values.length - 1);
  const pts = values.map((v, i) => `${(i * step).toFixed(1)},${(h - 2 - (v / max) * (h - 4)).toFixed(1)}`).join(' ');
  return `<svg viewBox="0 0 ${w} ${h}" aria-hidden="true"><polyline points="${pts}" fill="none" stroke="var(--cpu)" stroke-width="1.5" stroke-linejoin="round"/></svg>`;
}

function trend(p) {
  if (p === null || p === undefined) return '<span class="sub">–</span>';
  if (p === 0) return '<span class="sub">flat</span>';
  return `<span class="${p > 0 ? 'up' : 'down'}">${p > 0 ? '▲' : '▼'} ${Math.abs(p)}%</span>`;
}

export function renderUsage(u) {
  const body = $('usage-body');
  if (!body || !u) return;
  if (!u.total) {
    $('usage-meta').textContent = u.refreshing ? 'Reading session logs…' : '';
    body.innerHTML = `<div class="usage-empty">${u.refreshing ? 'Working out usage…' : 'No usage data yet.'}</div>`;
    return;
  }
  $('usage-meta').textContent = `${u.source} · updated ${new Date(u.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  if (!u.projects.length) {
    body.innerHTML = `<div class="usage-empty">No Claude or Codex usage in the last 30 days${u.accounts ? '' : ' (no Claude or Codex account found in T3 settings)'}. Other providers are not counted yet.</div>`;
    return;
  }
  const cell = (r) => `${fmtTokens(r.tokens)}${r.costUsd !== null ? `<div class="sub">$${r.costUsd.toFixed(2)}</div>` : ''}`;
  // "vs prior week" only once there is a prior week to compare against.
  const hasTrend = u.projects.some((p) => p.trendPct !== null && p.trendPct !== undefined);
  const trendCell = (t) => (hasTrend ? `<td class="hide-sm">${t === undefined ? '' : trend(t)}</td>` : '');
  const row = (title, d, t, extra = '', cls = '') => `<tr class="${cls}"><td>${esc(title)}</td><td>${cell(d.today)}</td><td>${cell(d.week)}</td>${trendCell(t)}<td class="hide-sm">${extra}</td></tr>`;
  // The card scrolls on its own, with the header and total row pinned, so list every project.
  const rows = u.projects.map((p) => row(p.title, p, p.trendPct, spark(p.daily))).join('');
  body.innerHTML = `<table class="usage-table"><thead><tr><th>Project</th><th>Today</th><th>7 days</th>${hasTrend ? '<th class="hide-sm">vs prior week</th>' : ''}<th class="hide-sm">Last 7 days</th></tr></thead><tbody>${rows}</tbody><tfoot>${row('All projects', u.total, undefined, spark(u.dailyTotals.slice(7)), 'total')}</tfoot></table>
    <div class="usage-empty">Tokens are input + output + cache writes; cache reads are excluded.</div>`;
}

async function load() {
  try {
    renderUsage(await (await fetch('/api/usage')).json());
  } catch { /* offline: keep the last render */ }
}
load();
setInterval(() => { if (!document.hidden) load(); }, 60_000);
setTimeout(load, 8_000); // first scan runs in the background; pick it up soon after
