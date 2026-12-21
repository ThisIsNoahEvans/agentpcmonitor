import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expandHome } from '../env.js';
import { getProviderAccounts } from '../collectors/providers.js';
import { collectProviderLimits } from '../collectors/limits.js';
import { buildResolver } from '../collectors/usageCore.js';
import { DAY, TOKEN_FIELDS, jsonObject, lookup, scanSessions } from './analytics-sources.js';

const MINUTE = 60_000;
const MAX_RECORDS = 4000;
let cached;
let pending;

function projectResolver() {
  const home = expandHome(process.env.T3CODE_HOME) || path.join(os.homedir(), '.t3');
  const file = expandHome(process.env.T3_STATE_DB) || path.join(home, 'userdata', 'statev2.sqlite');
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const projects = db.prepare('SELECT project_id AS id, title, workspace_root AS path FROM projection_projects').all();
    const roots = db.prepare(`SELECT project_id AS projectId, json_extract(payload_json, '$.worktreePath') AS path
      FROM orchestration_v2_projection_threads WHERE json_valid(payload_json)`).all();
    return buildResolver(projects, [...roots, ...projects.map((p) => ({ projectId: p.id, path: p.path }))]);
  } catch {
    return () => null;
  } finally {
    db?.close();
  }
}

async function collectUsage(now) {
  const configured = await getProviderAccounts();
  const accounts = configured.filter((a) => a.usageAccess !== 'denied');
  const denied = configured.filter((a) => a.usageAccess === 'denied' && a.homeDir);
  // A shared local log directory cannot isolate events belonging to a denied instance.
  const allowed = accounts.filter((a) => !denied.some((b) => a.kind === b.kind && a.homeDir === b.homeDir));
  const { records, sources } = await scanSessions(allowed, now - 31 * DAY);
  const resolve = projectResolver();
  const recent = records.sort((a, b) => b.ts - a.ts);
  return {
    at: now,
    sources,
    truncated: recent.length > MAX_RECORDS,
    records: recent.slice(0, MAX_RECORDS).map(({ cwd, ...r }) => {
      const project = resolve(cwd);
      return { ...r, project: project?.id === '_other' ? null : project?.title ?? null };
    }),
  };
}

export async function collect({ pc, now }) {
  if (!pending && (!cached || now - cached.at >= MINUTE)) {
    pending = collectUsage(now).then((result) => { cached = result; }).finally(() => { pending = null; });
  }
  if (pending) await pending;
  const aliases = jsonObject(process.env.ANALYTICS_ACCOUNT_GROUPS);
  const limits = pc.limits ?? collectProviderLimits();
  return { ...cached, accounts: (limits?.accounts ?? []).map((account) => ({
    id: account.id, provider: account.provider, label: account.label,
    group: typeof lookup(aliases, account.id) === 'string' ? aliases[account.id] : null,
    at: account.updatedAt, stale: account.stale,
    sessionUsedPct: account.sessionUsedPct, sessionResetsAt: account.sessionResetsAt,
    weeklyUsedPct: account.weeklyUsedPct, weeklyResetsAt: account.weeklyResetsAt,
  })) };
}

function validRate(rate) {
  return Array.isArray(rate) && rate.length === 4 && rate.every((n) => Number.isFinite(n) && n >= 0);
}

function eventCost(event, rates) {
  const rate = lookup(rates, `${event.provider}/${event.model}`) ?? lookup(rates, event.provider);
  if (!validRate(rate)) return null;
  return TOKEN_FIELDS.reduce((sum, key, i) => sum + event[key] * rate[i] / 1e6, 0);
}

function totals(events) {
  return events.reduce((sum, event) => ({
    events: sum.events + 1,
    tokens: sum.tokens + TOKEN_FIELDS.reduce((n, key) => n + event[key], 0),
    cost: event.cost === null ? sum.cost : (sum.cost ?? 0) + event.cost,
    unpriced: sum.unpriced + Number(event.cost === null),
  }), { events: 0, tokens: 0, cost: null, unpriced: 0 });
}

function breakdown(events, key, limit = 50) {
  const groups = new Map();
  for (const event of events) {
    const name = event[key] || 'Unknown';
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(event);
  }
  return [...groups].map(([name, rows]) => ({ name, ...totals(rows) }))
    .sort((a, b) => b.tokens - a.tokens).slice(0, limit);
}

export function summarize(pcs, now, { rates = {}, attribution = {}, predict = () => null } = {}) {
  const unique = new Map();
  const allowances = new Map();
  const coverage = [];
  for (const pc of pcs) {
    const data = pc.extensions?.analytics;
    const online = pc.status === 'online';
    const fresh = online && Number.isFinite(data?.at) && now - data.at < 5 * MINUTE;
    coverage.push({ name: pc.hostname || pc.id, status: pc.status, fresh, at: data?.at ?? null,
      sources: data?.sources ?? [], truncated: Boolean(data?.truncated) });
    for (const event of data?.records ?? []) {
      if (event.ts > now || event.ts < now - 30 * DAY ||
          !TOKEN_FIELDS.every((field) => Number.isSafeInteger(event[field]) && event[field] >= 0)) continue;
      const key = JSON.stringify([event.provider, event.session, event.id]);
      const prior = unique.get(key);
      if (prior && (prior.sourceAt > data.at || (prior.sourceAt === data.at && prior.ts >= event.ts))) continue;
      const ref = lookup(attribution, `${event.provider}/${event.session}`);
      unique.set(key, {
        ...event, sourceAt: data.at, sessionRef: `${event.provider}/${event.session}`, thread: typeof ref?.thread === 'string' ? ref.thread : null,
        task: typeof ref?.task === 'string' ? ref.task : null,
        pr: typeof ref?.mergedPR === 'string' ? ref.mergedPR : null,
        project: typeof ref?.project === 'string' ? ref.project : event.project,
        cost: eventCost(event, rates),
      });
    }
    for (const account of data?.accounts ?? []) {
      for (const window of ['session', 'weekly']) {
        const used = account[`${window}UsedPct`];
        if (!Number.isFinite(used) || used < 0 || used > 100) continue;
        const reset = Date.parse(account[`${window}ResetsAt`]);
        const identity = account.group ? ['shared', account.group] : [pc.id, account.id];
        const key = JSON.stringify([account.provider, identity, window]);
        const stale = !online || account.stale || !Number.isFinite(account.at) || now - account.at >= 15 * MINUTE || reset <= now;
        const prior = allowances.get(key);
        if (!prior || (prior.stale && !stale) || (prior.stale === stale && account.at > prior.at)) {
          allowances.set(key, { key, provider: account.provider, label: account.label, window,
            identified: Boolean(account.group), at: account.at, used, reset, stale });
        }
      }
    }
  }

  const events = [...unique.values()];
  const days = Array.from({ length: 8 }, (_, i) => totals(events.filter((r) =>
    r.ts > now - (i + 1) * DAY && r.ts <= now - i * DAY)));
  const priorDailyCost = days.slice(1).reduce((sum, day) => sum + (day.cost ?? 0), 0) / 7;
  const recent = events.filter((r) => r.ts > now - DAY);
  const repeated = breakdown(recent, 'sessionRef').filter((row) => row.events >= 20);
  const taskSessions = new Map();
  for (const { task, sessionRef } of recent) {
    if (!task) continue;
    if (!taskSessions.has(task)) taskSessions.set(task, new Set());
    taskSessions.get(task).add(sessionRef);
  }
  const repeatedTasks = [...taskSessions].filter(([, sessions]) => sessions.size >= 3)
    .map(([task, sessions]) => ({ task, sessions: sessions.size }));
  const activity = new Map();
  for (const event of events) {
    const day = new Date(event.ts).toISOString().slice(0, 10);
    if (!activity.has(day)) activity.set(day, []);
    activity.get(day).push(event);
  }

  return {
    coverage,
    periods: Object.fromEntries([1, 7, 30].map((days) => [days, totals(events.filter((r) => r.ts > now - days * DAY))])),
    breakdowns: Object.fromEntries(['provider', 'model', 'project', 'sessionRef', 'thread', 'task', 'pr'].map((key) => [key, breakdown(events, key)])),
    modelHistory: [...activity].sort(([a], [b]) => b.localeCompare(a))
      .map(([day, rows]) => ({ day, models: breakdown(rows, 'model', 20) })),
    allowances: [...allowances.values()].map(({ key, ...row }) => ({
      ...row, exhaustAt: row.stale ? null : predict(key, row, now),
    })),
    anomalies: {
      spend: coverage.length > 0 && coverage.every((pc) => pc.fresh && !pc.truncated &&
        pc.sources.length > 0 && pc.sources.every((source) => !source.incomplete)) &&
        days.every((day) => !day.unpriced) && priorDailyCost > 0 && days[0].cost >= Math.max(1, priorDailyCost * 3),
      repeated,
      repeatedTasks,
    },
  };
}

export function createPredictor() {
  const history = new Map();
  return (key, row, now) => {
    for (const [id, point] of history) if (point.reset <= now) history.delete(id);
    if (!Number.isFinite(row.reset) || row.reset <= now || row.at > now) return null;
    if (row.used === 100) return row.at;
    const baseline = history.get(key);
    if (!baseline || baseline.reset !== row.reset || baseline.used > row.used) {
      history.set(key, row);
      return null;
    }
    const elapsed = row.at - baseline.at;
    const change = row.used - baseline.used;
    if (elapsed < 5 * MINUTE || change <= 0) return null;
    const eta = row.at + (100 - row.used) * elapsed / change;
    return eta >= now && eta < row.reset ? eta : null;
  };
}

const predict = createPredictor();

export function sample({ snapshot, now }) {
  const config = {
    rates: jsonObject(process.env.ANALYTICS_RATES),
    attribution: jsonObject(process.env.ANALYTICS_ATTRIBUTION),
  };
  const pcs = snapshot.pcs ?? [];
  const all = summarize(pcs, now, { ...config, predict });
  const byPC = Object.fromEntries(pcs.map((pc) => [pc.id, summarize([pc], now, {
    ...config, predict: (key, row, at) => predict(JSON.stringify([pc.id, key]), row, at),
  })]));
  return { all, byPC };
}
