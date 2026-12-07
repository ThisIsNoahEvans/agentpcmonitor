import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

let dfCache = { rows: [], updatedAt: 0, inFlight: false, error: null };
let psCache = { available: false, running: 0, total: 0, containers: [], updatedAt: 0, inFlight: false, error: null };

function parseNdjson(stdout) {
  const rows = [];
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
      // skip malformed line
    }
  }
  return rows;
}

function refreshDockerPs() {
  const now = Date.now();
  if (psCache.inFlight || now - psCache.updatedAt < 4000) return;
  psCache.inFlight = true;
  execFileAsync('docker', ['ps', '-a', '--format', '{{json .}}'], { timeout: 4000 })
    .then(({ stdout }) => {
      const items = parseNdjson(stdout);
      const containers = items.map((c) => ({
        id: (c.ID || '').slice(0, 12),
        name: c.Names || '',
        image: c.Image || '',
        state: c.State || '',
        status: c.Status || '',
      }));
      const running = containers.filter((c) => c.state === 'running').length;
      psCache = {
        available: true,
        running,
        total: containers.length,
        containers: containers.slice(0, 12),
        problems: containers.filter((c) => c.state === 'restarting' || c.status.includes('(unhealthy)')),
        updatedAt: Date.now(),
        inFlight: false,
        error: null,
      };
    })
    .catch((err) => {
      psCache = {
        ...psCache,
        available: false,
        updatedAt: Date.now(),
        inFlight: false,
        error: err.message,
      };
    });
}

function refreshDockerDf() {
  const now = Date.now();
  if (dfCache.inFlight || now - dfCache.updatedAt < 30_000) return;
  dfCache.inFlight = true;
  execFileAsync('docker', ['system', 'df', '--format', '{{json .}}'], { timeout: 6000 })
    .then(({ stdout }) => {
      const rows = parseNdjson(stdout).map((r) => ({
        type: r.Type || '',
        totalCount: Number(r.TotalCount) || 0,
        active: Number(r.Active) || 0,
        size: r.Size || '0B',
        reclaimable: r.Reclaimable || '0B',
      }));
      dfCache = { rows, updatedAt: Date.now(), inFlight: false, error: null };
    })
    .catch((err) => {
      dfCache = { ...dfCache, updatedAt: Date.now(), inFlight: false, error: err.message };
    });
}

export async function collectDocker() {
  refreshDockerPs();
  refreshDockerDf();
  return {
    available: psCache.available,
    running: psCache.running,
    total: psCache.total,
    containers: psCache.containers,
    problems: psCache.problems || [],
    df: dfCache.rows,
    dfUpdatedAt: dfCache.updatedAt,
  };
}
