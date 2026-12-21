import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expandHome } from '../env.js';
import { getProviderAccounts } from '../collectors/providers.js';
import { collectProviderLimits } from '../collectors/limits.js';
import { buildResolver } from '../collectors/usageCore.js';
import { DAY, TOKEN_FIELDS, fitAnalyticsPayload, jsonObject, lookup, scanSessions } from './analytics-sources.js';
import { collectLinks, indexLinks } from './analytics-attribution.js';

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
  // The full configured list lets the scanner block shared stores of denied instances and report the gap.
  const { records, sources } = await scanSessions(configured, now - 31 * DAY);
  const resolve = projectResolver();
  const recent = records.sort((a, b) => b.ts - a.ts);
  const kept = recent.slice(0, MAX_RECORDS);
  const { readable, ...attribution } = collectLinks({
    now, sessions: new Set(kept.map((r) => `${r.provider}/${r.session}`)),
  });
  return {
    at: now,
    sources,
    truncated: recent.length > MAX_RECORDS,
    attribution: { ...attribution, readable },
    records: kept.map(({ cwd, ...r }) => {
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
  const payload = fitAnalyticsPayload({ ...cached, accounts: (limits?.accounts ?? []).map((account) => ({
    id: account.id, provider: account.provider, label: account.label,
    group: typeof lookup(aliases, account.id) === 'string' ? aliases[account.id] : null,
    at: account.updatedAt, stale: account.stale,
    sessionUsedPct: account.sessionUsedPct, sessionResetsAt: account.sessionResetsAt,
    weeklyUsedPct: account.weeklyUsedPct, weeklyResetsAt: account.weeklyResetsAt,
  })) });
  // The byte budget may have dropped older records; their session links are no longer useful.
  const links = payload.attribution?.links;
  if (!links) return payload;
  const sessions = new Set(payload.records.map((r) => `${r.provider}/${r.session}`));
  return { ...payload, attribution: { ...payload.attribution, links: links.filter((l) => sessions.has(`${l.provider}/${l.session}`)) } };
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

function breakdown(events, key, limit = 50, idKey = null) {
  const groups = new Map();
  for (const event of events) {
    const name = event[key] || 'Unknown';
    const id = idKey && event[idKey] ? event[idKey] : null;
    const group = id ? JSON.stringify(['id', id]) : JSON.stringify(['name', name]);
    if (!groups.has(group)) groups.set(group, { name, id, rows: [] });
    groups.get(group).rows.push(event);
  }
  // Distinct identities that share a label stay separate and are told apart by id.
  const labels = new Map();
  for (const { name } of groups.values()) labels.set(name, (labels.get(name) ?? 0) + 1);
  const all = [...groups.values()].map(({ name, id, rows }) => ({
    name: id && labels.get(name) > 1 ? `${name} (${id.slice(0, 8)})` : name,
    ...(id ? { id } : {}), ...totals(rows),
  })).sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name));
  return { rows: all.slice(0, limit), omitted: Math.max(0, all.length - limit) };
}

function attributionSummary(events, pcs, links) {
  const share = (field) => {
    const known = events.filter((event) => event[field]);
    return { events: known.length, tokens: totals(known).tokens };
  };
  const reports = pcs.map((pc) => pc.extensions?.analytics?.attribution).filter(Boolean);
  return {
    total: { events: events.length, tokens: totals(events).tokens },
    thread: share('thread'), task: share('task'), pr: share('pr'),
    // Sessions left unknown because the evidence matched more than one thread, task or PR.
    ambiguousSessions: reports.reduce((n, r) => n + (Number.isFinite(r.ambiguous) ? r.ambiguous : 0), 0) +
      [...links.values()].filter((link) => link.conflict).length,
    unlinkedSessions: reports.reduce((n, r) => n + (Number.isFinite(r.unlinked) ? r.unlinked : 0), 0),
    unreadable: pcs.filter((pc) => pc.extensions?.analytics && pc.extensions.analytics.attribution?.readable !== true).length,
    truncated: reports.some((r) => r.truncated),
  };
}

export function summarize(pcs, now, { rates = {}, attribution = {}, predict = () => null } = {}) {
  const unique = new Map();
  const allowances = new Map();
  const coverage = [];
  // Links derived from each machine's own T3 state. Only the machines in this scope
  // contribute, so machine and fleet views attribute from the evidence they can see.
  const links = indexLinks(pcs.map((pc) => pc.extensions?.analytics?.attribution?.links));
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
      const sessionRef = `${event.provider}/${event.session}`;
      const ref = lookup(attribution, sessionRef);
      const auto = links.get(sessionRef);
      const linked = auto && !auto.conflict ? auto : null;
      // Operator mappings override automatic links field by field. A PR only counts
      // for work up to its verified merge time.
      const manualThread = typeof ref?.thread === 'string';
      unique.set(key, {
        ...event, sourceAt: data.at, sessionRef,
        thread: manualThread ? ref.thread : linked?.title ?? null,
        threadId: manualThread ? null : linked?.thread ?? null,
        task: typeof ref?.task === 'string' ? ref.task : linked?.task ?? null,
        pr: typeof ref?.mergedPR === 'string' ? ref.mergedPR
          : linked?.pr && Number.isFinite(linked.mergedAt) && event.ts <= linked.mergedAt ? linked.pr : null,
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
  const repeated = breakdown(recent, 'sessionRef').rows.filter((row) => row.events >= 20);
  const taskSessions = new Map();
  for (const { task, sessionRef } of recent) {
    if (!task) continue;
    if (!taskSessions.has(task)) taskSessions.set(task, new Set());
    taskSessions.get(task).add(sessionRef);
  }
  const repeatedTasks = [...taskSessions].filter(([, sessions]) => sessions.size >= 3)
    .map(([task, sessions]) => ({ task, sessions: sessions.size }))
    .sort((a, b) => b.sessions - a.sessions || a.task.localeCompare(b.task)).slice(0, 20);
  const activity = new Map();
  for (const event of events) {
    const day = new Date(event.ts).toISOString().slice(0, 10);
    if (!activity.has(day)) activity.set(day, []);
    activity.get(day).push(event);
  }

  const dimensions = [['provider'], ['model'], ['project'], ['sessionRef'], ['thread', 'threadId'], ['task'], ['pr']];
  const groups = Object.fromEntries(dimensions.map(([key, id]) => [key, breakdown(events, key, 50, id)]));

  return {
    coverage,
    periods: Object.fromEntries([1, 7, 30].map((days) => [days, totals(events.filter((r) => r.ts > now - days * DAY))])),
    breakdowns: Object.fromEntries(dimensions.map(([key]) => [key, groups[key].rows])),
    // Rows beyond the per-dimension cap are counted here instead of being sent.
    omitted: Object.fromEntries(dimensions.map(([key]) => [key, groups[key].omitted])),
    attribution: attributionSummary(events, pcs, links),
    modelHistory: [...activity].sort(([a], [b]) => b.localeCompare(a))
      .map(([day, rows]) => ({ day, ...(({ rows: models, omitted }) => ({ models, omitted }))(breakdown(rows, 'model', 20)) })),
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
