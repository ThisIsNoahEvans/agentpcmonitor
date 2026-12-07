// Agent activity from T3 Code's database, opened read-only and reused across polls
// with cached prepared statements. T3 owns the schema, so any failure resets the
// connection and simply yields no agent notifications — never a crash.
import os from 'node:os';
import path from 'node:path';

import { expandHome } from '../env.js';

const T3_HOME = expandHome(process.env.T3CODE_HOME) || path.join(os.homedir(), '.t3');
const DB_PATH = expandHome(process.env.T3_STATE_DB) || path.join(T3_HOME, 'userdata', 'statev2.sqlite');
const MIN_RUN_SEC = Number(process.env.APM_MIN_RUN_SEC ?? 120);

let sqlite;
let db = null;
let stmts = null;
let warned = false;

// Subagent threads report to their parent, not to you.
const TOP_LEVEL = `json_extract(t.payload_json, '$.lineage.parentThreadId') IS NULL AND t.deleted_at IS NULL`;
const THREAD = `JOIN orchestration_v2_projection_threads t ON t.thread_id = x.thread_id
  LEFT JOIN projection_projects p ON p.project_id = t.project_id`;

export function closeAgentEventsDb() {
  if (db) {
    try {
      db.close();
    } catch {}
  }
  db = null;
  stmts = null;
}

async function ensurePrepared() {
  if (db && stmts) return stmts;
  sqlite ??= await import('node:sqlite');
  db = new sqlite.DatabaseSync(DB_PATH, { readOnly: true });
  stmts = {
    requests: db.prepare(`
      SELECT x.runtime_request_id AS id, x.kind, x.created_at AS at, t.title, p.title AS project
      FROM orchestration_v2_projection_runtime_requests x ${THREAD}
      WHERE x.status = 'pending' AND t.deleted_at IS NULL`),
    runs: db.prepare(`
      SELECT x.run_id AS id, x.status, x.requested_at AS started, x.completed_at AS at, t.title, p.title AS project
      FROM orchestration_v2_projection_runs x ${THREAD}
      WHERE x.completed_at > ? AND x.status IN ('completed', 'failed') AND ${TOP_LEVEL}
      ORDER BY x.completed_at LIMIT 50`),
    tasks: db.prepare(`
      SELECT task_id AS id, title, last_run_at AS at FROM scheduled_tasks
      WHERE last_run_status = 'failed' AND last_run_at > ?`),
    // Timeline rows: anything overlapping [from, to]. T3 persists these, so history survives our restarts.
    tlRuns: db.prepare(`
      SELECT x.run_id AS id, x.thread_id AS thread, x.status, x.requested_at AS start, x.completed_at AS end, t.title, p.title AS project
      FROM orchestration_v2_projection_runs x ${THREAD}
      WHERE x.requested_at < ? AND (x.completed_at IS NULL OR x.completed_at > ?) AND ${TOP_LEVEL}
      ORDER BY x.requested_at LIMIT 3000`),
    tlRequests: db.prepare(`
      SELECT x.runtime_request_id AS id, x.thread_id AS thread, x.kind, x.created_at AS start, x.resolved_at AS end
      FROM orchestration_v2_projection_runtime_requests x ${THREAD}
      WHERE x.created_at < ? AND (x.resolved_at IS NULL OR x.resolved_at > ?) AND ${TOP_LEVEL}
      ORDER BY x.created_at LIMIT 3000`),
  };
  return stmts;
}

export async function collectAgentEvents(sinceIso) {
  try {
    const s = await ensurePrepared();
    const where = (title, project) => [project, title].filter(Boolean).join(' · ');
    const events = [];

    for (const r of s.requests.all()) {
      events.push({
        id: `request:${r.id}`,
        at: r.at,
        category: 'agent-input',
        urgent: true,
        pending: true,
        title: r.kind === 'user_input' ? 'Agent has a question' : 'Agent needs approval',
        body: where(r.title, r.project),
      });
    }

    for (const r of s.runs.all(sinceIso)) {
      const seconds = (Date.parse(r.at) - Date.parse(r.started)) / 1000;
      if (r.status === 'completed' && seconds < MIN_RUN_SEC) continue;
      events.push({
        id: `run:${r.id}:${r.status}`,
        at: r.at,
        category: 'agent-done',
        title: r.status === 'failed' ? 'Agent run failed' : `Agent finished (${Math.max(1, Math.round(seconds / 60))}m)`,
        body: where(r.title, r.project),
      });
    }

    for (const r of s.tasks.all(sinceIso)) {
      events.push({
        id: `task:${r.id}:${r.at}`,
        at: r.at,
        category: 'agent-done',
        title: 'Scheduled task failed',
        body: r.title,
      });
    }
    return events;
  } catch (err) {
    closeAgentEventsDb();
    if (!warned) console.error(`[agent events] ${err.message}`);
    warned = true;
    return [];
  }
}

// Raw run / waiting-on-you rows for the timeline view; empty when T3's DB is unavailable.
export async function collectTimelineRows(fromIso, toIso) {
  try {
    const s = await ensurePrepared();
    return { runs: s.tlRuns.all(toIso, fromIso), requests: s.tlRequests.all(toIso, fromIso) };
  } catch (err) {
    closeAgentEventsDb();
    return { runs: [], requests: [] };
  }
}
