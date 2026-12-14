// Self-contained: the hub sends these functions to Node over SSH, without installing files.
export function activity(DatabaseSync, file) {
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    return db.prepare(`
      WITH active AS (
        SELECT thread_id, 'running' AS state FROM orchestration_v2_projection_runs
          WHERE status IN ('preparing', 'running') AND completed_at IS NULL
        UNION ALL
        SELECT thread_id, 'waiting' FROM orchestration_v2_projection_runtime_requests
          WHERE status = 'pending'
      )
      SELECT substr(t.title,1,120) AS title, substr(p.title,1,60) AS project,
        max(a.state) AS state
      FROM active a JOIN orchestration_v2_projection_threads t USING(thread_id)
      LEFT JOIN projection_projects p ON p.project_id = t.project_id
      WHERE t.deleted_at IS NULL GROUP BY a.thread_id
      ORDER BY state DESC, title LIMIT 100`).all();
  } catch {
    return null; // No T3 installation, busy database or incompatible schema.
  } finally {
    db?.close();
  }
}

export async function probe() {
  const os = await import('node:os');
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const root = path.parse(os.homedir()).root;
  const cpu = () => os.cpus().reduce((sum, { times }) => {
    sum.idle += times.idle;
    sum.total += Object.values(times).reduce((a,b) => a+b, 0);
    return sum;
  }, { idle: 0, total: 0 });
  const start = cpu();
  const disk = fs.statfsSync(root);
  const total = os.totalmem();
  const threads = activity(DatabaseSync, process.env.T3_STATE_DB ||
    path.join(process.env.T3CODE_HOME || path.join(os.homedir(), '.t3'), 'userdata', 'statev2.sqlite'));
  await new Promise(resolve => setTimeout(resolve, 750));
  const end = cpu();
  const elapsed = end.total - start.total;
  return {
    hostname: os.hostname(), platform: os.type() === 'Windows_NT' ? 'Windows' : os.type(),
    uptime: os.uptime(), model: os.cpus()[0]?.model || '', cores: os.cpus().length,
    cpu: elapsed > 0 ? Math.max(0, 100 * (1 - (end.idle - start.idle) / elapsed)) : null,
    memory: { total, used: total - os.freemem() },
    disk: { root, total: disk.blocks * disk.bsize, used: (disk.blocks - disk.bfree) * disk.bsize },
    threads,
  };
}
