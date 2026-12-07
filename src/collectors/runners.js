import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const HOME = os.homedir();
const RUNNERS_ROOT = path.join(HOME, 'actions-runner');

const WORK_WARN_BYTES = 3 * 1024 * 1024 * 1024; // 3 GB per runner
const TOTAL_WORK_WARN_BYTES = 10 * 1024 * 1024 * 1024; // 10 GB total

// Caches for slower / rate-limited sources
const workSizeCache = new Map(); // name -> { bytes, updatedAt, inFlight }
const journalCache = new Map(); // name -> { errors, updatedAt, inFlight }
const ghApiCache = new Map(); // repo -> { runners: Map<name, info>, updatedAt, error, inFlight }

async function discoverRunners() {
  const found = [];
  let entries;
  try {
    entries = await fs.readdir(RUNNERS_ROOT, { withFileTypes: true });
  } catch {
    return found;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('_')) continue;
    const dir = path.join(RUNNERS_ROOT, entry.name);
    const runnerFile = path.join(dir, '.runner');
    try {
      const raw = await fs.readFile(runnerFile, 'utf8');
      const cleaned = raw.replace(/^\uFEFF/, '');
      const cfg = JSON.parse(cleaned);
      let scope = null;
      let scopeKind = null;
      let apiPath = null;
      if (cfg.gitHubUrl) {
        const repoM = String(cfg.gitHubUrl).match(/github\.com\/([^/]+\/[^/]+?)(?:\.git|\/)?$/i);
        const orgM = !repoM && String(cfg.gitHubUrl).match(/github\.com\/([^/]+?)(?:\/)?$/i);
        if (repoM) {
          scope = repoM[1];
          scopeKind = 'repo';
          apiPath = `repos/${scope}/actions/runners`;
        } else if (orgM) {
          scope = orgM[1];
          scopeKind = 'org';
          apiPath = `orgs/${scope}/actions/runners`;
        }
      }
      found.push({
        name: entry.name,
        dir,
        agentName: cfg.agentName || entry.name,
        repo: scope,
        scopeKind,
        apiPath,
        gitHubUrl: cfg.gitHubUrl || null,
        workFolder: cfg.workFolder || '_work',
      });
    } catch {
      // Not a configured runner dir
    }
  }

  found.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  return found;
}

async function getSystemdStatus(name) {
  const unit = `gh-runner@${name}.service`;
  try {
    const { stdout } = await execFileAsync(
      'systemctl',
      [
        '--user',
        'show',
        unit,
        '--property=ActiveState,SubState,NRestarts,MemoryCurrent,MainPID',
      ],
      { timeout: 3000 }
    );
    const props = {};
    for (const line of stdout.split('\n')) {
      const idx = line.indexOf('=');
      if (idx > 0) props[line.slice(0, idx)] = line.slice(idx + 1).trim();
    }
    const mem = Number(props.MemoryCurrent);
    const restarts = Number(props.NRestarts);
    return {
      unit,
      active: props.ActiveState === 'active',
      activeState: props.ActiveState || 'unknown',
      subState: props.SubState || 'unknown',
      nRestarts: Number.isFinite(restarts) ? restarts : 0,
      memoryBytes: Number.isFinite(mem) ? mem : 0,
      mainPid: Number(props.MainPID) || null,
    };
  } catch {
    return {
      unit,
      active: false,
      activeState: 'unknown',
      subState: 'unknown',
      nRestarts: 0,
      memoryBytes: 0,
      mainPid: null,
    };
  }
}

async function getActiveWorkers() {
  try {
    const { stdout } = await execFileAsync(
      'ps',
      ['-eo', 'pid=,pcpu=,rss=,args='],
      { timeout: 3000, maxBuffer: 4 * 1024 * 1024 }
    );
    const workers = [];
    for (const line of stdout.split('\n')) {
      if (!line.includes('Runner.Worker')) continue;
      const m = line.trim().match(/^(\d+)\s+([\d.]+)\s+(\d+)\s+(.*)$/);
      if (!m) continue;
      const pid = Number(m[1]);
      let cwd = '';
      try {
        cwd = await fs.readlink(`/proc/${pid}/cwd`);
      } catch {
        // process may have exited or unreadable
      }
      workers.push({
        pid,
        cpuPct: Number(m[2]),
        rssBytes: Number(m[3]) * 1024,
        args: m[4],
        cwd,
      });
    }
    return workers;
  } catch {
    return [];
  }
}

async function parseDiagLogs(runnerDir) {
  const diagDir = path.join(runnerDir, '_diag');
  const result = {
    currentJob: null,
    lastJob: null,
    recentFailures: 0,
  };
  let files;
  try {
    files = await fs.readdir(diagDir);
  } catch {
    return result;
  }

  // Scan up to 8 newest Runner_*.log files (newest first) until we find job events
  const runnerLogs = files.filter((f) => f.startsWith('Runner_') && f.endsWith('.log')).sort().reverse().slice(0, 8);
  for (const logFile of runnerLogs) {
    try {
      const logPath = path.join(diagDir, logFile);
      const stat = await fs.stat(logPath);
      const readLen = Math.min(stat.size, 256 * 1024);
      const fh = await fs.open(logPath, 'r');
      const buf = Buffer.alloc(readLen);
      await fh.read(buf, 0, readLen, stat.size - readLen);
      await fh.close();
      const text = buf.toString('utf8');

      let lastStarted = null;
      let lastCompleted = null;
      let failures = 0;

      for (const line of text.split('\n')) {
        const runM = line.match(/WRITE LINE:\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}Z):\s+Running job:\s+(.+?)\r?$/);
        if (runM) {
          lastStarted = { startedAt: runM[1].replace(' ', 'T'), name: runM[2].trim() };
          continue;
        }
        const doneM = line.match(/WRITE LINE:\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}Z):\s+Job\s+(.+?)\s+completed with result:\s+(\S+)/);
        if (doneM) {
          const res = doneM[3].trim();
          lastCompleted = {
            finishedAt: doneM[1].replace(' ', 'T'),
            name: doneM[2].trim(),
            result: res,
          };
          if (res.toLowerCase() === 'failed' || res.toLowerCase() === 'canceled') {
            failures += 1;
          }
        }
      }

      if (lastStarted || lastCompleted) {
        result.lastJob = lastCompleted;
        result.recentFailures = failures;
        if (lastStarted && (!lastCompleted || lastStarted.startedAt >= lastCompleted.finishedAt)) {
          result.currentJob = lastStarted.name;
        }
        break;
      }
    } catch {
      // ignore log read races
    }
  }

  return result;
}

function getWorkSizeCached(name, workDir) {
  const now = Date.now();
  const cached = workSizeCache.get(name) || { bytes: 0, updatedAt: 0, inFlight: false };
  if (!cached.inFlight && now - cached.updatedAt >= 30_000) {
    cached.inFlight = true;
    workSizeCache.set(name, cached);
    execFileAsync('du', ['-sb', workDir], { timeout: 15_000 })
      .then(({ stdout }) => {
        const bytes = Number(stdout.trim().split(/\s+/)[0]) || 0;
        workSizeCache.set(name, { bytes, updatedAt: Date.now(), inFlight: false });
      })
      .catch(() => {
        workSizeCache.set(name, { bytes: cached.bytes, updatedAt: Date.now(), inFlight: false });
      });
  }
  return cached.bytes;
}

function getJournalErrorsCached(name) {
  const now = Date.now();
  const cached = journalCache.get(name) || { errors: [], updatedAt: 0, inFlight: false };
  if (!cached.inFlight && now - cached.updatedAt >= 30_000) {
    cached.inFlight = true;
    journalCache.set(name, cached);
    execFileAsync(
      'journalctl',
      ['--user', '-u', `gh-runner@${name}.service`, '-p', 'err', '--since', '24 hours ago', '--no-pager', '-q', '-n', '5', '-o', 'short-iso'],
      { timeout: 3000 }
    )
      .then(({ stdout }) => {
        const errors = stdout
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean);
        journalCache.set(name, { errors, updatedAt: Date.now(), inFlight: false });
      })
      .catch(() => {
        journalCache.set(name, { errors: cached.errors, updatedAt: Date.now(), inFlight: false });
      });
  }
  return cached.errors;
}

function getGitHubRunnersCached(apiPath) {
  if (!apiPath) return null;
  const now = Date.now();
  const cached = ghApiCache.get(apiPath) || { runners: new Map(), updatedAt: 0, error: null, inFlight: false };
  if (!cached.inFlight && now - cached.updatedAt >= 60_000) {
    cached.inFlight = true;
    ghApiCache.set(apiPath, cached);
    execFileAsync('gh', ['api', apiPath, '--paginate'], { timeout: 8000 })
      .then(({ stdout }) => {
        // Handle single or concatenated JSON objects from --paginate
        const map = new Map();
        const parsed = JSON.parse(stdout);
        for (const r of parsed.runners || []) {
          map.set(r.name, {
            id: r.id,
            status: r.status,
            busy: Boolean(r.busy),
            labels: (r.labels || []).map((l) => l.name),
          });
        }
        ghApiCache.set(apiPath, { runners: map, updatedAt: Date.now(), error: null, inFlight: false });
      })
      .catch((err) => {
        ghApiCache.set(apiPath, {
          runners: cached.runners,
          updatedAt: Date.now(),
          error: err.message,
          inFlight: false,
        });
      });
  }
  return cached;
}

export async function collectRunners() {
  const discovered = await discoverRunners();
  if (!discovered.length) {
    return {
      runners: [],
      summary: { total: 0, active: 0, busy: 0, totalWorkBytes: 0 },
      alerts: [],
    };
  }

  const uniqueApiPaths = [...new Set(discovered.map((r) => r.apiPath).filter(Boolean))];
  const [workers, ...ghResults] = await Promise.all([
    getActiveWorkers(),
    ...uniqueApiPaths.map((apiPath) => getGitHubRunnersCached(apiPath)),
  ]);

  const ghByApiPath = new Map();
  uniqueApiPaths.forEach((apiPath, i) => ghByApiPath.set(apiPath, ghResults[i]));

  const runners = await Promise.all(
    discovered.map(async (r) => {
      const workDir = path.join(r.dir, r.workFolder);
      const [service, diag, workBytes, journalErrors] = await Promise.all([
        getSystemdStatus(r.name),
        parseDiagLogs(r.dir),
        getWorkSizeCached(r.name, workDir),
        getJournalErrorsCached(r.name),
      ]);

      const prefix = r.dir + path.sep;
      const worker = workers.find((w) => w.args.includes(prefix) || w.cwd.startsWith(prefix)) || null;
      const busy = Boolean(worker);

      const ghScope = ghByApiPath.get(r.apiPath);
      const ghInfo = ghScope?.runners?.get(r.agentName) || null;

      return {
        name: r.name,
        agentName: r.agentName,
        repo: r.repo,
        scopeKind: r.scopeKind,
        service,
        busy,
        worker: worker ? { pid: worker.pid, cpuPct: worker.cpuPct, rssBytes: worker.rssBytes } : null,
        currentJob: busy ? diag.currentJob : null,
        lastJob: diag.lastJob,
        recentFailures: diag.recentFailures,
        journalErrorCount: journalErrors.length,
        lastJournalError: journalErrors.length ? journalErrors[journalErrors.length - 1] : null,
        workBytes,
        workWarn: workBytes >= WORK_WARN_BYTES,
        github: ghInfo,
      };
    })
  );

  const alerts = [];
  let activeCount = 0;
  let busyCount = 0;
  let totalWorkBytes = 0;

  for (const r of runners) {
    if (r.service.active) activeCount += 1;
    else {
      alerts.push({
        severity: 'error',
        runner: r.name,
        message: `${r.name} service is ${r.service.activeState} (${r.service.subState})`,
      });
    }
    if (r.busy) busyCount += 1;
    totalWorkBytes += r.workBytes;

    if (r.service.nRestarts > 0) {
      alerts.push({
        severity: 'warn',
        runner: r.name,
        message: `${r.name} has restarted ${r.service.nRestarts} time(s)`,
      });
    }
    if (r.workWarn) {
      alerts.push({
        severity: 'warn',
        runner: r.name,
        message: `${r.name} _work is ${(r.workBytes / (1024 ** 3)).toFixed(1)} GB`,
      });
    }
    if (r.github && r.github.status !== 'online' && r.service.active) {
      alerts.push({
        severity: 'warn',
        runner: r.name,
        message: `${r.name} reports ${r.github.status} on GitHub`,
      });
    }
  }

  if (totalWorkBytes >= TOTAL_WORK_WARN_BYTES) {
    alerts.push({
      severity: 'warn',
      runner: 'all',
      message: `Total runner _work usage is ${(totalWorkBytes / (1024 ** 3)).toFixed(1)} GB`,
    });
  }

  return {
    runners,
    summary: {
      total: runners.length,
      active: activeCount,
      busy: busyCount,
      totalWorkBytes,
    },
    alerts,
  };
}
