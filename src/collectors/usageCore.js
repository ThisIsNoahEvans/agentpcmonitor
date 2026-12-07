// Pure logic for per-project usage: path attribution, day/week/month roll-ups,
// optional cost estimates and budget conditions. No I/O, so it is easy to test.

export const OTHER_PROJECT = { id: '_other', title: 'Outside T3 projects' };

const DAY_MS = 86_400_000;

// Local calendar day, e.g. 2026-12-07.
export function dayKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function startOfDay(ms) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

// Longest-prefix match of a working directory against known project roots and
// thread worktrees. `roots` is [{ path, projectId }].
export function buildResolver(projects, roots) {
  const titles = new Map(projects.map((p) => [p.id, p.title]));
  const sorted = roots
    .filter((r) => r.path && titles.has(r.projectId))
    .map((r) => ({ path: r.path.replace(/\/+$/, ''), projectId: r.projectId }))
    .sort((a, b) => b.path.length - a.path.length);
  return function resolve(cwd) {
    if (cwd) {
      for (const r of sorted) {
        if (cwd === r.path || cwd.startsWith(`${r.path}/`)) return { id: r.projectId, title: titles.get(r.projectId) };
      }
    }
    return OTHER_PROJECT;
  };
}

// "1.5m" / "200k" / "5000000" -> number of tokens, or null when unset/invalid.
export function parseTokens(v) {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([kmb]?)\s*$/i.exec(String(v ?? ''));
  if (!m) return null;
  const n = Number(m[1]) * ({ k: 1e3, m: 1e6, b: 1e9 }[m[2].toLowerCase()] || 1);
  return n > 0 ? n : null;
}

// USAGE_BUDGET_PROJECTS="Vellum=2m,agentpcmonitor=500k" -> { vellum: {title, tokens} }
export function parseProjectBudgets(v) {
  const out = {};
  for (const part of String(v || '').split(',')) {
    const i = part.lastIndexOf('=');
    const tokens = i > 0 ? parseTokens(part.slice(i + 1)) : null;
    if (tokens) out[part.slice(0, i).trim().toLowerCase()] = { title: part.slice(0, i).trim(), tokens };
  }
  return out;
}

// USAGE_COST_PER_MTOK="input,output,cacheRead,cacheWrite" in dollars, or null.
export function parseRates(v) {
  const p = String(v || '').split(',').map((x) => Number(x.trim()));
  if (p.length !== 4 || p.some((x) => !Number.isFinite(x) || x < 0)) return null;
  return { input: p[0], output: p[1], cacheRead: p[2], cacheWrite: p[3] };
}

const ZERO = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const add = (a, b) => { a.input += b.input; a.output += b.output; a.cacheRead += b.cacheRead; a.cacheWrite += b.cacheWrite; };
// "Used" tokens leave out cache reads, which re-count the same context every turn.
const used = (t) => t.input + t.output + t.cacheWrite;
const cost = (t, r) => (r ? (t.input * r.input + t.output * r.output + t.cacheRead * r.cacheRead + t.cacheWrite * r.cacheWrite) / 1e6 : null);

// records: [{ ts, cwd, input, output, cacheRead, cacheWrite }] (already de-duplicated)
export function summarizeUsage(records, resolve, { now = Date.now(), rates = null } = {}) {
  const today = startOfDay(now);
  const cut = { today, week: today - 6 * DAY_MS, month: today - 29 * DAY_MS, prevWeek: today - 13 * DAY_MS };
  const projects = new Map();
  const total = { today: ZERO(), week: ZERO(), month: ZERO() };
  const daily = Array.from({ length: 14 }, () => 0);
  const ensure = (p) => {
    if (!projects.has(p.id)) projects.set(p.id, { id: p.id, title: p.title, today: ZERO(), week: ZERO(), month: ZERO(), prevWeekUsed: 0, daily: Array(7).fill(0) });
    return projects.get(p.id);
  };
  for (const r of records) {
    if (!(r.ts >= cut.month)) continue;
    const day = startOfDay(r.ts);
    const p = ensure(resolve(r.cwd));
    const t = { input: r.input || 0, output: r.output || 0, cacheRead: r.cacheRead || 0, cacheWrite: r.cacheWrite || 0 };
    if (day >= cut.month) { add(p.month, t); add(total.month, t); }
    if (day >= cut.week) {
      add(p.week, t); add(total.week, t);
      p.daily[Math.round((day - cut.week) / DAY_MS)] += used(t);
    }
    if (day >= cut.today) { add(p.today, t); add(total.today, t); }
    if (day >= cut.prevWeek && day < cut.week) p.prevWeekUsed += used(t);
    if (day >= cut.prevWeek) daily[Math.round((day - cut.prevWeek) / DAY_MS)] += used(t);
  }
  const shape = (t) => ({ tokens: used(t), cacheRead: t.cacheRead, costUsd: cost(t, rates) });
  const list = [...projects.values()].map((p) => {
    const week = used(p.week);
    return {
      id: p.id, title: p.title,
      today: shape(p.today), week: shape(p.week), month: shape(p.month),
      daily: p.daily,
      // Change against the 7 days before; null when there was nothing to compare to.
      trendPct: p.prevWeekUsed > 0 ? Math.round(((week - p.prevWeekUsed) / p.prevWeekUsed) * 100) : null,
    };
  }).sort((a, b) => b.week.tokens - a.week.tokens || b.month.tokens - a.month.tokens);
  return { total: { today: shape(total.today), week: shape(total.week), month: shape(total.month) }, dailyTotals: daily, projects: list };
}

// Budget conditions for the notification engine (same shape as rules.js uses).
// budgets: { daily, weekly, projectDaily: {nameLower: {title,tokens}} } in tokens.
export function budgetConditions(usage, budgets) {
  const out = [];
  if (!usage?.projects || !budgets) return out;
  const n = (v) => (v >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : v >= 1e3 ? `${Math.round(v / 1e3)}k` : String(v));
  const check = (key, title, spent, limit, label) => {
    out.push({
      key, category: 'limits', raise: spent >= limit, clear: spent < limit * 0.9, holdSec: 0,
      title, body: `${n(spent)} of the ${n(limit)} ${label} budget used`,
    });
  };
  if (budgets.daily) check('budget:daily', 'Daily AI token budget passed', usage.total.today.tokens, budgets.daily, 'daily');
  if (budgets.weekly) check('budget:weekly', 'Weekly AI token budget passed', usage.total.week.tokens, budgets.weekly, 'weekly');
  for (const [name, b] of Object.entries(budgets.projectDaily || {})) {
    // Several T3 projects can share a title, so budgets cover all of them.
    const spent = usage.projects.filter((x) => x.title.toLowerCase() === name).reduce((sum, x) => sum + x.today.tokens, 0);
    check(`budget:project:${name}`, `${b.title} passed its daily AI budget`, spent, b.tokens, 'daily');
  }
  return out;
}
