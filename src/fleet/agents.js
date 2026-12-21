// Fleet "agents" module: loaded by the host (and by companions) when this file exists.
//
//   collect({ pc, now })  runs on every machine, locally. Reads T3 Code's own database
//                         read-only and returns recent run outcomes and pending requests.
//                         Self-contained so a companion needs nothing else from this repo.
//   sample({ snapshot, now, dataDir, notify })   host only, after snapshot.pcs is filled.
//                         Returns the inbox, timeline and machine signals (snapshot.fleet.agents).
//   action({ body, role, send, now, snapshot })  host only, POST /api/fleet/agents.
//
// No remote command is ever sent: `send` is deliberately unused, and there is no
// execute() export, so a companion cannot be asked to do anything by this module.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const CACHE_MS = 15_000;
const WINDOW_MS = 24 * 3_600_000;
const LIMIT = 60;

const home = () => process.env.T3CODE_HOME || path.join(os.homedir(), '.t3');
const expand = (p) => (p && p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p);
const dbPath = () => expand(process.env.T3_STATE_DB) || path.join(expand(home()), 'userdata', 'statev2.sqlite');

const ms = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v : null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
};
const clip = (v, n) => String(v ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, n);

// Same link the SSH probe builds: this machine's own T3 web origin (APM_T3_WEB_URL)
// plus its environment id. Null when either is missing.
async function threadLinker() {
  let origin = null;
  try {
    const url = new URL(process.env.APM_T3_WEB_URL);
    if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password) origin = url.origin;
  } catch { /* unset or invalid */ }
  if (!origin) return () => null;
  let env = '';
  try { env = (await fs.readFile(path.join(path.dirname(dbPath()), 'environment-id'), 'utf8')).trim(); } catch { /* not found */ }
  return env ? (id) => `${origin}/threads/${encodeURIComponent(env)}/${encodeURIComponent(id)}` : () => null;
}

const JOIN = `JOIN orchestration_v2_projection_threads t ON t.thread_id = x.thread_id
  LEFT JOIN projection_projects p ON p.project_id = t.project_id`;
const TOP_LEVEL = `json_extract(t.payload_json, '$.lineage.parentThreadId') IS NULL`;

async function readT3(now) {
  const file = dbPath();
  try {
    await fs.access(file);
  } catch {
    return { available: false, reason: 'T3 Code database not found' };
  }
  let db;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(file, { readOnly: true });
    const since = new Date(now - WINDOW_MS).toISOString();
    const threadUrl = await threadLinker();
    const runs = db.prepare(`
      SELECT x.run_id AS id, x.thread_id AS threadId, x.status, x.requested_at AS startedAt, x.completed_at AS endedAt,
        t.title AS title, p.title AS project
      FROM orchestration_v2_projection_runs x ${JOIN}
      WHERE x.completed_at > ? AND x.status IN ('completed', 'failed') AND t.deleted_at IS NULL AND ${TOP_LEVEL}
      ORDER BY x.completed_at DESC LIMIT ${LIMIT}`).all(since);
    // Subagents too: their approvals still need a person.
    const requests = db.prepare(`
      SELECT x.runtime_request_id AS id, x.thread_id AS threadId, x.kind, x.created_at AS at, t.title AS title, p.title AS project
      FROM orchestration_v2_projection_runtime_requests x ${JOIN}
      WHERE x.status = 'pending' AND t.deleted_at IS NULL
      ORDER BY x.created_at DESC LIMIT ${LIMIT}`).all();
    return {
      available: true,
      runs: runs.map((r) => ({
        id: String(r.id), threadId: String(r.threadId), status: r.status, startedAt: ms(r.startedAt), endedAt: ms(r.endedAt),
        title: clip(r.title, 120), project: clip(r.project, 60), url: threadUrl(r.threadId),
      })),
      requests: requests.map((r) => ({
        id: String(r.id), threadId: String(r.threadId), kind: clip(r.kind, 30), at: ms(r.at),
        title: clip(r.title, 120), project: clip(r.project, 60), url: threadUrl(r.threadId),
      })),
    };
  } catch (err) {
    // T3 owns the schema: a different version simply reads as unavailable here.
    return { available: false, reason: clip(`T3 Code database unreadable: ${err.message}`, 160) };
  } finally {
    try { db?.close(); } catch { /* already closed */ }
  }
}

let cache = { key: '', at: 0, value: null, inflight: null };

export async function collect({ now = Date.now() } = {}) {
  const key = dbPath();
  if (cache.key === key && cache.value && now - cache.at < CACHE_MS) return cache.value;
  if (cache.key === key && cache.inflight) return cache.inflight;
  const inflight = readT3(now).then((t3) => {
    const { available, reason, runs = [], requests = [] } = t3;
    const value = { v: 1, at: now, platform: process.platform, t3: { available, reason: reason || '' }, runs, requests };
    cache = { key, at: now, value, inflight: null };
    return value;
  });
  cache = { ...cache, key, inflight };
  return inflight;
}

// --- host side -----------------------------------------------------------------

const engines = new Map(); // dataDir -> Promise<engine>
let latest = null;

function engineFor(dataDir, notify) {
  if (!engines.has(dataDir)) {
    engines.set(dataDir, Promise.all([import('../notify/fleetAgents.js'), import('../notify/fleetBridge.js')]).then(([{ createFleetAgents }, bridge]) => {
      // Delivery runs in the background so a slow push service cannot stall the host's poll.
      const engine = createFleetAgents({ dataDir, notify, deferDelivery: true });
      bridge.registerFleetDigest((now) => latest?.digestLines(now) || []);
      return engine;
    }));
  }
  return engines.get(dataDir).then((engine) => {
    engine.setNotify(notify);
    latest = engine;
    return engine;
  });
}

export async function sample({ snapshot, now = Date.now(), dataDir, notify } = {}) {
  if (!dataDir) return null;
  const engine = await engineFor(dataDir, typeof notify === 'function' ? notify : null);
  return engine.sample(snapshot, now);
}

export async function action({ body, role, now = Date.now(), snapshot } = {}) {
  if (!latest) return { ok: false, error: 'The agents module has not started sampling yet' };
  return latest.action({ body: body && typeof body === 'object' ? body : {}, role, snapshot, now });
}

// Tests and shutdown: drop engines and flush what they hold.
export async function reset() {
  const all = await Promise.all([...engines.values()]);
  await Promise.all(all.map(async (e) => { await e.settled(); await e.flush(); }));
  engines.clear();
  latest = null;
  cache = { key: '', at: 0, value: null, inflight: null };
}
