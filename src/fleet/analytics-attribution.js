import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expandHome } from '../env.js';

// Read-only correlation of provider log sessions with T3 threads, tracker issues and
// merged pull requests. Evidence comes only from the local T3 state database: native
// provider session ids, linked tracker issues and the PR snapshots T3 already synced.
// Anything that cannot be tied to exactly one thread, task or merged PR stays unknown.

// T3 driver -> provider name used on log records. Native ids of these drivers are the
// session ids found in each provider's own store.
export const DRIVERS = { claudeAgent: 'Claude', codex: 'Codex', antigravity: 'Antigravity', cursor: 'Cursor', opencode: 'OpenCode' };
const MAX_LINKS = 400;
// Links share the analytics transport budget with the usage records, so keep them small.
export const MAX_LINK_BYTES = 48 * 1024;
const MAX_TITLE = 80;
const FUTURE_SKEW = 5 * 60_000;

function parse(json) {
  try {
    const value = JSON.parse(json);
    return value && typeof value === 'object' ? value : null;
  } catch { return null; }
}

function text(value, max = 200) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;
}

export function defaultStateDb() {
  const home = expandHome(process.env.T3CODE_HOME) || path.join(os.homedir(), '.t3');
  return expandHome(process.env.T3_STATE_DB) || path.join(home, 'userdata', 'statev2.sqlite');
}

// A tracker issue is a task only when it names a tracker, a scope or key and a display key.
export function taskOf(issue) {
  if (!issue || typeof issue !== 'object') return null;
  const tracker = text(issue.tracker, 40);
  const key = text(issue.key, 80);
  const display = text(issue.displayKey, 80) ?? (tracker === 'github' && /^\d+$/.test(key ?? '') ? `#${key}` : key);
  if (!tracker || !display) return null;
  let scope = text(issue.scope, 120);
  if (scope && tracker === 'github') scope = scope.toLowerCase();
  const name = scope ? `${scope}${display.startsWith('#') ? '' : ' '}${display}` : display;
  return { id: JSON.stringify([tracker, text(issue.host, 120)?.toLowerCase() ?? null, scope, key ?? display]), name };
}

// Merge evidence is T3's own synced PR snapshot. It must be internally consistent: a
// merged state, a past merge time, and a URL matching the recorded host, repository
// and number. The PR number and URL path give the stable display reference.
export function mergedPR(pr, now = Date.now()) {
  if (!pr || typeof pr !== 'object') return null;
  const snapshot = pr.snapshot;
  const mergedAt = Date.parse(snapshot?.mergedAt);
  if (snapshot?.state !== 'merged' || !Number.isFinite(mergedAt) || mergedAt > now + FUTURE_SKEW) return null;
  const host = text(pr.host, 120)?.toLowerCase();
  const repository = text(pr.repository, 200)?.toLowerCase();
  const number = pr.number;
  if (!host || !repository || !Number.isSafeInteger(number) || number <= 0 ||
      !/^[\w.-]+\/[\w.-]+$/.test(repository)) return null;
  let url;
  try { url = new URL(pr.url); } catch { return null; }
  const match = /^\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\/?$/.exec(url.pathname);
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== host || !match ||
      match[1].toLowerCase() !== repository || Number(match[2]) !== number) return null;
  return { key: `${host}/${repository}#${number}`, ref: `${match[1]}#${number}`, mergedAt };
}

function distinct(items, key) {
  return [...new Map(items.map((item) => [key(item), item])).values()];
}

function prKey(pr) {
  return `${text(pr?.host, 120)?.toLowerCase()}/${text(pr?.repository, 200)?.toLowerCase()}#${pr?.number}`;
}

function snapshotTime(pr) {
  return [pr?.snapshot?.syncedAt, pr?.snapshot?.updatedAt, pr?.linkedAt].map(Date.parse).find(Number.isFinite) ?? 0;
}

// The thread payload and the older per-thread table can describe the same PR. The more
// recently synced description wins; a stale open snapshot never hides a newer merge.
function mergePRs(...lists) {
  const latest = new Map();
  for (const pr of lists.flat()) {
    const key = prKey(pr);
    const prior = latest.get(key);
    if (!prior || snapshotTime(pr) > snapshotTime(prior)) latest.set(key, pr);
  }
  return [...latest.values()];
}

function classify(thread, threads, now, seen = new Set()) {
  const own = thread.issues.map(taskOf).filter(Boolean);
  const prs = thread.pullRequests;
  if ((own.length || prs.length) || thread.relationship !== 'subagent' || seen.has(thread.id)) {
    return { issues: own, prs, inherited: false };
  }
  // A subagent thread carries no work items of its own: its spend belongs to the
  // thread that launched it, resolved through the recorded parent link only.
  const parent = threads.get(thread.parent);
  if (!parent) return { issues: own, prs, inherited: false };
  seen.add(thread.id);
  return { ...classify(parent, threads, now, seen), inherited: true };
}

/**
 * Pure correlation step. `rows` are provider-thread rows, `threads` maps thread ids to
 * parsed thread rows and `sessions` is the set of "Provider/session" refs seen in logs.
 */
export function buildLinks({ rows, threads, sessions, now }) {
  const bySession = new Map();
  for (const row of rows) {
    const provider = DRIVERS[row.driver];
    const ref = parse(row.native);
    if (!provider || ref?.strength !== 'strong' || typeof ref.nativeId !== 'string' || !ref.nativeId) continue;
    if (ref.driver && ref.driver !== row.driver) continue;
    const key = `${provider}/${ref.nativeId}`;
    if (!sessions.has(key)) continue;
    if (!bySession.has(key)) bySession.set(key, new Set());
    bySession.get(key).add(row.threadId);
  }

  const links = [];
  let ambiguous = 0;
  let unlinked = 0;
  for (const session of sessions) {
    const ids = bySession.get(session);
    if (!ids) { unlinked += 1; continue; }
    const thread = ids.size === 1 ? threads.get([...ids][0]) : null;
    if (!thread) { ambiguous += 1; continue; }

    const { issues, prs } = classify(thread, threads, now);
    const tasks = distinct(issues, (item) => item.id);
    const merged = distinct(prs.map((pr) => mergedPR(pr, now)).filter(Boolean), (item) => item.key);
    const [provider, ...rest] = session.split('/');
    links.push({
      provider, session: rest.join('/'), thread: thread.id, title: thread.title,
      task: tasks.length === 1 ? tasks[0].name : null,
      pr: merged.length === 1 ? merged[0].ref : null,
      mergedAt: merged.length === 1 ? merged[0].mergedAt : null,
      ambiguous: [tasks.length > 1 && 'task', merged.length > 1 && 'pr'].filter(Boolean),
    });
  }
  // Sessions arrive newest first, so the oldest links are the ones dropped.
  const kept = [];
  let bytes = 0;
  for (const link of links.slice(0, MAX_LINKS)) {
    bytes += Buffer.byteLength(JSON.stringify(link)) + 1;
    if (bytes > MAX_LINK_BYTES) break;
    kept.push(link);
  }
  return { links: kept, truncated: kept.length < links.length, ambiguous, unlinked };
}

function readThreads(db) {
  const threads = new Map();
  const rows = db.prepare(`SELECT thread_id AS id, title, payload_json AS payload
    FROM orchestration_v2_projection_threads`).all();
  let table = [];
  try {
    table = db.prepare(`SELECT thread_id AS id, host, repository, number, url, linked_at AS linkedAt,
      snapshot_json AS snapshot FROM projection_thread_pull_requests`).all();
  } catch {}
  const legacy = new Map();
  for (const row of table) {
    if (!legacy.has(row.id)) legacy.set(row.id, []);
    legacy.get(row.id).push({ host: row.host, repository: row.repository, number: row.number, url: row.url,
      linkedAt: row.linkedAt, snapshot: parse(row.snapshot) });
  }
  for (const row of rows) {
    const payload = parse(row.payload) ?? {};
    threads.set(row.id, {
      id: row.id,
      title: text(row.title, MAX_TITLE) ?? text(payload.title, MAX_TITLE) ?? row.id,
      issues: Array.isArray(payload.issues) ? payload.issues : [],
      pullRequests: mergePRs(Array.isArray(payload.pullRequests) ? payload.pullRequests : [], legacy.get(row.id) ?? []),
      relationship: payload.lineage?.relationshipToParent ?? null,
      parent: payload.lineage?.parentThreadId ?? null,
    });
  }
  return threads;
}

/** Reads the T3 state database read-only. Failure leaves every session unknown. */
export function collectLinks({ sessions, now, file = defaultStateDb() }) {
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const rows = db.prepare(`SELECT driver, thread_id AS threadId,
      json_extract(payload_json, '$.nativeThreadRef') AS native
      FROM orchestration_v2_projection_provider_threads WHERE thread_id IS NOT NULL`).all();
    return { ...buildLinks({ rows, threads: readThreads(db), sessions, now }), readable: true };
  } catch {
    return { links: [], truncated: false, ambiguous: 0, unlinked: sessions.size, readable: false };
  } finally {
    db?.close();
  }
}

/**
 * Combines links reported by one or more machines. Machines that disagree on a
 * session's thread leave it unknown rather than choosing one. Task and PR must match too.
 */
export function indexLinks(reports) {
  const index = new Map();
  for (const links of reports) {
    for (const link of Array.isArray(links) ? links : []) {
      if (typeof link?.provider !== 'string' || typeof link.session !== 'string' || typeof link.thread !== 'string') continue;
      const key = `${link.provider}/${link.session}`;
      const prior = index.get(key);
      if (!prior) { index.set(key, { ...link }); continue; }
      if (prior.conflict) continue;
      if (prior.thread !== link.thread) { index.set(key, { conflict: true }); continue; }
      for (const field of ['task', 'pr']) {
        if (prior[field] !== (link[field] ?? null)) {
          prior[field] = null;
          if (field === 'pr') prior.mergedAt = null;
        }
      }
    }
  }
  return index;
}
