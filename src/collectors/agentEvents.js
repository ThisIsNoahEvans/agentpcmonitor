// Agent activity from T3 Code's database, opened read-only. T3 owns the schema,
// so any failure here just means no agent notifications, never a crash.
import os from 'node:os';
import path from 'node:path';

const DB_PATH = process.env.T3_STATE_DB || path.join(os.homedir(), '.t3', 'userdata', 'statev2.sqlite');
const MIN_RUN_SEC = Number(process.env.APM_MIN_RUN_SEC ?? 120);

let sqlite;
let warned = false;

// Subagent threads report to their parent, not to you.
const TOP_LEVEL = `json_extract(t.payload_json, '$.lineage.parentThreadId') IS NULL AND t.deleted_at IS NULL`;
const THREAD = `JOIN orchestration_v2_projection_threads t ON t.thread_id = x.thread_id
  LEFT JOIN projection_projects p ON p.project_id = t.project_id`;

export async function collectAgentEvents(sinceIso) {
  let db;
  try {
    sqlite ??= await import('node:sqlite');
    db = new sqlite.DatabaseSync(DB_PATH, { readOnly: true });
    const where = (title, project) => [project, title].filter(Boolean).join(' · ');
    const events = [];

    const requests = db.prepare(`
      SELECT x.runtime_request_id AS id, x.kind, x.created_at AS at, t.title, p.title AS project
      FROM orchestration_v2_projection_runtime_requests x ${THREAD}
      WHERE x.status = 'pending' AND t.deleted_at IS NULL`).all();
    for (const r of requests) {
      events.push({
        id: `request:${r.id}`, at: r.at, category: 'agent-input', urgent: true, pending: true,
        title: r.kind === 'user_input' ? 'Agent has a question' : 'Agent needs approval',
        body: where(r.title, r.project),
      });
    }

    const runs = db.prepare(`
      SELECT x.run_id AS id, x.status, x.requested_at AS started, x.completed_at AS at, t.title, p.title AS project
      FROM orchestration_v2_projection_runs x ${THREAD}
      WHERE x.completed_at > ? AND x.status IN ('completed', 'failed') AND ${TOP_LEVEL}
      ORDER BY x.completed_at LIMIT 50`).all(sinceIso);
    for (const r of runs) {
      const seconds = (Date.parse(r.at) - Date.parse(r.started)) / 1000;
      if (r.status === 'completed' && seconds < MIN_RUN_SEC) continue;
      events.push({
        id: `run:${r.id}:${r.status}`, at: r.at, category: 'agent-done',
        title: r.status === 'failed' ? 'Agent run failed' : `Agent finished (${Math.max(1, Math.round(seconds / 60))}m)`,
        body: where(r.title, r.project),
      });
    }

    const tasks = db.prepare(`
      SELECT task_id AS id, title, last_run_at AS at FROM scheduled_tasks
      WHERE last_run_status = 'failed' AND last_run_at > ?`).all(sinceIso);
    for (const r of tasks) {
      events.push({
        id: `task:${r.id}:${r.at}`, at: r.at, category: 'agent-done',
        title: 'Scheduled task failed', body: r.title,
      });
    }
    return events;
  } catch (err) {
    if (!warned) console.error(`[agent events] ${err.message}`);
    warned = true;
    return [];
  } finally {
    db?.close();
  }
}
