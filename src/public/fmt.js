// Shared formatters, escaping, and semantic helpers across all dashboard modules.

export const C = {
  cpu: 'var(--cpu)',
  mem: 'var(--mem)',
  gpu: 'var(--gpu)',
  disk: 'var(--disk)',
  ok: 'var(--ok)',
  warn: 'var(--warn)',
  bad: 'var(--bad)',
  muted: 'var(--faint)',
};

const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC_MAP[c]);

export function setText(el, val) {
  if (el && el.textContent !== val) el.textContent = val;
}

export function fmtBytes(b) {
  if (!Number.isFinite(b) || b < 0) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = b;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i += 1; }
  return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${u[i]}`;
}

export const fmtRate = (bps) => `${fmtBytes(bps || 0)}/s`;

export function fmtTemp(c, unit = 'C') {
  if (c == null || !Number.isFinite(c)) return '';
  if (unit === 'F') return `${Math.round((c * 9) / 5 + 32)}°F`;
  return `${c >= 100 ? Math.round(c) : Math.round(c)}°C`;
}

export function fmtTempPrecise(c, unit = 'C') {
  if (c == null || !Number.isFinite(c)) return '';
  if (unit === 'F') return `${((c * 9) / 5 + 32).toFixed(1)}°F`;
  return `${c.toFixed(1)}°C`;
}

export function fmtTokens(n) {
  if (!Number.isFinite(n)) return '0';
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`;
  return String(Math.round(n));
}

export function fmtUptime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '—';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}

export function fmtDur(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '0m';
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))}s`;
  const m = Math.round(ms / 60_000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

export function fmtEta(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '<1m';
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${Math.max(min, 1)}m`;
  const h = ms / 3_600_000;
  if (h < 48) return `${Math.round(h)}h`;
  return `${Math.round(h / 24)}d`;
}

export function ago(isoOrMs) {
  const t = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

export function resetIn(iso, compact = false) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const s = Math.floor((t - Date.now()) / 1000);
  if (s <= 0) return 'resetting';
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const span = d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
  return compact ? span : `in ${span}`;
}

export const fmtClock = (ms) =>
  new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

export const fmtDateTime = (ms) =>
  new Date(ms).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });

export const levelColor = (pct, warn = 70, bad = 90) =>
  pct >= bad ? C.bad : pct >= warn ? C.warn : null;

export const sevClass = (pct, warn = 70, bad = 90) =>
  pct >= bad ? 'bad' : pct >= warn ? 'warn' : 'ok';

export function tempSev(c, chip = '') {
  if (c == null) return '';
  const isNvme = chip.toLowerCase().includes('nvme') || chip.toLowerCase().includes('dimm');
  if (isNvme) return c >= 70 ? 'bad' : c >= 55 ? 'warn' : 'ok';
  return c >= 85 ? 'bad' : c >= 72 ? 'warn' : 'ok';
}

export function pdot(a) {
  const c = /^#[0-9a-f]{3,8}$/i.test(a?.color || '') ? ` style="background:${a.color}"` : '';
  return `<span class="pdot p-${esc(a?.provider || '')}"${c}></span>`;
}

export const isLimitErr = (a) =>
  a.status === 'error' ||
  (!a.updatedAt && a.note && !Number.isFinite(a.weeklyUsedPct) && !Number.isFinite(a.sessionUsedPct));

export const limitErrLabel = (a) =>
  /sign|verif|auth|token/i.test(a.note || '')
    ? 'Sign-in'
    : a.status === 'error'
      ? 'Error'
      : 'Offline';

export function cappedReset(a) {
  const iso = (a.sessionUsedPct ?? 0) >= 100 ? a.sessionResetsAt : a.weeklyResetsAt;
  return resetIn(iso);
}

export function accountMaxUsed(a) {
  const s = Number.isFinite(a.sessionUsedPct) ? a.sessionUsedPct : -1;
  const w = Number.isFinite(a.weeklyUsedPct) ? a.weeklyUsedPct : -1;
  return Math.max(s, w);
}

export function accountHeadroom(a) {
  if (a.status === 'untracked' || isLimitErr(a)) return -1;
  const m = accountMaxUsed(a);
  if (m < 0) return -1;
  return Math.max(0, 100 - m);
}

export function shortModel(m) {
  if (!m) return '';
  return m.replace(/^claude-/, '').replace(/^gpt-/, 'gpt-');
}

export function shortWorkspace(ws) {
  if (!ws) return '';
  const parts = ws.split(' / ');
  return parts[0] || ws;
}

export function barHtml(pct, color, cls = '') {
  const v = Math.min(100, Math.max(0, Number(pct) || 0));
  return `<div class="bar ${cls}"><span style="width:${v.toFixed(1)}%;background:${color}"></span></div>`;
}
