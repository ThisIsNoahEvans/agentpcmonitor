// GitHub Actions self-hosted runner collector.
// Key optimizations vs the original implementation:
// - Discovered runner configs cached by ~/actions-runner mtime + 60s TTL.
// - Systemd status fetched in a single shared batched `systemctl --user show` call.
// - Active Runner.Worker processes come from the unified /proc scanner (0 extra `ps` calls).
// - `_diag` logs cached per runner by (newestFilename, size, mtimeMs), avoiding reading
//   and regex-scanning up to 8x256KB every 2s when logs haven't changed.
// - `_work` sizes persisted across restarts and refreshed sequentially through `duQueue`
//   (ionice -c 3 nice -n 19) on busy->idle transitions, _work mtime changes (>=2m),
//   explicit rescan/cleanup, or a 20m safety interval (instead of 8 parallel `du` every 30s).
// - Journal errors fetched in ONE batched `journalctl` call every 2m active / 5m idle.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expandHome } from '../env.js';
import { runnerPeers } from './runnerPeers.js';
import { queueDuBytes } from './duQueue.js';
import { getLastProcScan, scanProcesses } from './procScan.js';
import { getCachedUnit, queryUserUnits } from './systemdUnits.js';

const execFileAsync = promisify(execFile);
const HOME = os.homedir();
const RUNNERS_ROOT = expandHome(process.env.APM_RUNNERS_DIR) || path.join(HOME, 'actions-runner');
const RUNNER_UNIT_PREFIX = process.env.APM_RUNNER_UNIT_PREFIX || 'gh-runner@';
const WORK_CACHE_FILE = path.join(HOME, '.cache', 'agentpcmonitor', 'runner-work-sizes.json');

const WORK_WARN_BYTES = 3 * 1024 * 1024 * 1024; // 3 GB per runner
const DISCOVER_TTL_MS = 60_000;
const DIAG_ACTIVE_MS = 4_000;
const DIAG_IDLE_MS = 15_000;
const WORK_MTIME_DEBOUNCE_MS = 2 * 60_000;
const WORK_SAFETY_TTL_MS = 20 * 60_000;
const JOURNAL_ACTIVE_MS = 2 * 60_000;
const JOURNAL_IDLE_MS = 5 * 60_000;
const GH_API_TTL_MS = 2 * 60_000;

// Caches
let discoveredCache = { runners: [], rootMtimeMs: 0, updatedAt: 0 };
const diagCache = new Map(); // runnerDir -> { checkedAt, newestName, size, mtimeMs, result }
const workSizeCache = new Map(); // name -> { bytes, updatedAt, dirMtimeMs, inFlight, dirty }
const prevBusyByRunner = new Map(); // name -> boolean
const ghOfflineByRunner = new Map(); // name -> { sampleAt, count } of offline samples while the service ran
const ghApiCache = new Map(); // apiPath -> { runners: Map, updatedAt, error, inFlight }

let journalBatchCache = { byUnit: new Map(), updatedAt: 0, inFlight: false };
let saveWorkTimer = null;

// Load persisted runner _work sizes so restarts don't zero them or burst `du`
try {
  const saved = JSON.parse(await fs.readFile(WORK_CACHE_FILE, 'utf8'));
  if (saved && typeof saved === 'object') {
    for (const [name, entry] of Object.entries(saved)) {
      if (entry && Number.isFinite(entry.bytes)) {
        workSizeCache.set(name, {
          bytes: entry.bytes,
          updatedAt: Number(entry.updatedAt) || 0,
          dirMtimeMs: Number(entry.dirMtimeMs) || 0,
          inFlight: false,
          dirty: false,
        });
      }
    }
  }
} catch {}

function scheduleSaveWorkCache() {
  if (saveWorkTimer) return;
  saveWorkTimer = setTimeout(async () => {
    saveWorkTimer = null;
    const obj = {};
    for (const [name, v] of workSizeCache) {
      obj[name] = { bytes: v.bytes, updatedAt: v.updatedAt, dirMtimeMs: v.dirMtimeMs };
    }
    try {
      await fs.mkdir(path.dirname(WORK_CACHE_FILE), { recursive: true });
      await fs.writeFile(WORK_CACHE_FILE, JSON.stringify(obj));
    } catch {}
  }, 1000);
  saveWorkTimer.unref?.();
}

export function invalidateRunnerWorkSizes() {
  for (const entry of workSizeCache.values()) {
    entry.dirty = true;
  }
}

export async function discoverRunners() {
  const now = Date.now();
  let rootMtimeMs = 0;
  try {
    const st = await fs.stat(RUNNERS_ROOT);
    rootMtimeMs = st.mtimeMs;
  } catch {
    discoveredCache = { runners: [], rootMtimeMs: 0, updatedAt: now };
    return [];
  }

  if (
    discoveredCache.updatedAt > 0 &&
    discoveredCache.rootMtimeMs === rootMtimeMs &&
    now - discoveredCache.updatedAt < DISCOVER_TTL_MS
  ) {
    return discoveredCache.runners;
  }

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
        unit: `${RUNNER_UNIT_PREFIX}${entry.name}.service`,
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
  discoveredCache = { runners: found, rootMtimeMs, updatedAt: now };
  return found;
}

export async function getDiscoveredRunnerUnits() {
  const discovered = await discoverRunners();
  return discovered.map((r) => r.unit);
}

async function parseDiagLogsCached(runnerDir, minCheckMs) {
  const now = Date.now();
  const prev = diagCache.get(runnerDir);
  if (prev && now - prev.checkedAt < minCheckMs) {
    return prev.result;
  }

  const diagDir = path.join(runnerDir, '_diag');
  const empty = { currentJob: null, lastJob: null, recentFailures: 0 };
  let files;
  try {
    files = await fs.readdir(diagDir);
  } catch {
    diagCache.set(runnerDir, { checkedAt: now, newestName: null, size: 0, mtimeMs: 0, result: empty });
    return empty;
  }

  const runnerLogs = files
    .filter((f) => f.startsWith('Runner_') && f.endsWith('.log'))
    .sort()
    .reverse()
    .slice(0, 8);

  if (!runnerLogs.length) {
    diagCache.set(runnerDir, { checkedAt: now, newestName: null, size: 0, mtimeMs: 0, result: empty });
    return empty;
  }

  // Check if the newest log file is completely unchanged since last parse
  const newestName = runnerLogs[0];
  try {
    const newestStat = await fs.stat(path.join(diagDir, newestName));
    if (
      prev &&
      prev.newestName === newestName &&
      prev.size === newestStat.size &&
      prev.mtimeMs === newestStat.mtimeMs
    ) {
      prev.checkedAt = now;
      return prev.result;
    }

    const result = { currentJob: null, lastJob: null, recentFailures: 0 };
    for (let i = 0; i < runnerLogs.length; i++) {
      const logFile = runnerLogs[i];
      try {
        const logPath = path.join(diagDir, logFile);
        const stat = i === 0 ? newestStat : await fs.stat(logPath);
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
          if (!line.includes('WRITE LINE:')) continue;
          const runM = line.match(
            /WRITE LINE:\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}Z):\s+Running job:\s+(.+?)\r?$/
          );
          if (runM) {
            lastStarted = { startedAt: runM[1].replace(' ', 'T'), name: runM[2].trim() };
            continue;
          }
          const doneM = line.match(
            /WRITE LINE:\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}Z):\s+Job\s+(.+?)\s+completed with result:\s+(\S+)/
          );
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

    diagCache.set(runnerDir, {
      checkedAt: now,
      newestName,
      size: newestStat.size,
      mtimeMs: newestStat.mtimeMs,
      result,
    });
    return result;
  } catch {
    return prev?.result || empty;
  }
}

async function getWorkSizeSmart(name, workDir, { jobFinished = false } = {}) {
  const now = Date.now();
  const cached = workSizeCache.get(name) || {
    bytes: 0,
    updatedAt: 0,
    dirMtimeMs: 0,
    inFlight: false,
    dirty: true,
  };

  if (jobFinished) cached.dirty = true;

  let dirMtimeMs = cached.dirMtimeMs;
  if (!cached.inFlight && (cached.dirty || now - cached.updatedAt >= WORK_MTIME_DEBOUNCE_MS)) {
    try {
      dirMtimeMs = (await fs.stat(workDir)).mtimeMs;
    } catch {
      dirMtimeMs = 0;
    }
  }

  const mtimeChanged = dirMtimeMs > 0 && dirMtimeMs !== cached.dirMtimeMs;
  const age = now - cached.updatedAt;
  const shouldScan =
    !cached.inFlight &&
    (cached.updatedAt === 0 ||
      cached.dirty ||
      (mtimeChanged && age >= WORK_MTIME_DEBOUNCE_MS) ||
      age >= WORK_SAFETY_TTL_MS);

  if (shouldScan) {
    cached.inFlight = true;
    cached.dirty = false;
    workSizeCache.set(name, cached);
    queueDuBytes(workDir, { priority: 'low', timeoutMs: 30_000 })
      .then((bytes) => {
        workSizeCache.set(name, {
          bytes,
          updatedAt: Date.now(),
          dirMtimeMs,
          inFlight: false,
          dirty: false,
        });
        scheduleSaveWorkCache();
      })
      .catch(() => {
        workSizeCache.set(name, {
          ...cached,
          updatedAt: Date.now(),
          inFlight: false,
        });
      });
  }

  return cached.bytes;
}

function refreshJournalErrorsBatch(units, minIntervalMs) {
  const now = Date.now();
  if (journalBatchCache.inFlight || now - journalBatchCache.updatedAt < minIntervalMs || !units.length) {
    return;
  }
  journalBatchCache.inFlight = true;
  const args = ['--user'];
  for (const u of units) args.push('-u', u);
  args.push('-p', 'err', '--since', '24 hours ago', '--no-pager', '-q', '-n', '40', '-o', 'json');

  execFileAsync('journalctl', args, { timeout: 4000, maxBuffer: 2 * 1024 * 1024 })
    .then(({ stdout }) => {
      const byUnit = new Map();
      for (const line of stdout.split('\n')) {
        if (!line.trim()) continue;
        try {
          const entry = JSON.parse(line);
          const unit = entry._SYSTEMD_USER_UNIT || entry.USER_UNIT;
          if (!unit) continue;
          const list = byUnit.get(unit) || [];
          const ts = entry.__REALTIME_TIMESTAMP
            ? new Date(Number(entry.__REALTIME_TIMESTAMP) / 1000).toISOString()
            : '';
          const msg = typeof entry.MESSAGE === 'string' ? entry.MESSAGE : '';
          list.push(ts ? `${ts} ${msg}`.trim() : msg);
          if (list.length > 5) list.shift();
          byUnit.set(unit, list);
        } catch {}
      }
      journalBatchCache = { byUnit, updatedAt: Date.now(), inFlight: false };
    })
    .catch(() => {
      journalBatchCache = { ...journalBatchCache, updatedAt: Date.now(), inFlight: false };
    });
}

function parsePaginatedGhRunners(stdout) {
  const map = new Map();
  // gh api --paginate may return one JSON object or multiple concatenated JSON objects
  const text = stdout.trim();
  if (!text) return map;
  const chunks = [];
  try {
    chunks.push(JSON.parse(text));
  } catch {
    // Handle concatenated JSON objects `}{`
    for (const part of text.split(/\}\s*\{/)) {
      const normalized = `${part.startsWith('{') ? '' : '{'}${part}${part.endsWith('}') ? '' : '}'}`;
      try {
        chunks.push(JSON.parse(normalized));
      } catch {}
    }
  }
  for (const parsed of chunks) {
    for (const r of parsed.runners || []) {
      map.set(r.name, {
        id: r.id,
        status: r.status,
        busy: Boolean(r.busy),
        labels: (r.labels || []).map((l) => l.name),
      });
    }
  }
  return map;
}

function getGitHubRunnersCached(apiPath) {
  if (!apiPath) return null;
  const now = Date.now();
  const cached = ghApiCache.get(apiPath) || { runners: new Map(), updatedAt: 0, error: null, inFlight: false };
  if (!cached.inFlight && now - cached.updatedAt >= GH_API_TTL_MS) {
    cached.inFlight = true;
    ghApiCache.set(apiPath, cached);
    execFileAsync('gh', ['api', apiPath, '--paginate'], { timeout: 8000 })
      .then(({ stdout }) => {
        const map = parsePaginatedGhRunners(stdout);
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

/**
 * 'busy' | 'idle' | 'standby' | 'down'. An on-demand runner has a unit that is not enabled at
 * boot and that something else (such as an autoscaler) starts when jobs queue. Stopped cleanly,
 * it is on standby. An enabled unit that is stopped, or any unit that failed, is down.
 */
export function classifyRunner(service, busy = false) {
  if (service.active) return busy ? 'busy' : 'idle';
  const stopped = service.activeState === 'inactive' || service.activeState === 'deactivating';
  const onDemand = service.unitFileState === 'disabled';
  return stopped && onDemand && service.result === 'success' ? 'standby' : 'down';
}

/**
 * GitHub's status is polled every couple of minutes, so one offline sample may predate the
 * runner starting or catch it between two jobs. Only two in a row, taken while the service
 * was running, count as offline.
 */
export function confirmGithubOffline(name, { serviceActive, status, sampleAt }, seen = ghOfflineByRunner) {
  if (!serviceActive || !status || status === 'online') {
    seen.delete(name);
    return false;
  }
  const prev = seen.get(name);
  if (!prev) seen.set(name, { sampleAt, count: 1 });
  else if (prev.sampleAt !== sampleAt) seen.set(name, { sampleAt, count: prev.count + 1 });
  return seen.get(name).count >= 2;
}

const remoteReports = runnerPeers(process.env.APM_RUNNER_PEERS);

export async function collectRunners({ procScan = null, unitMap = null, active = true } = {}) {
  const discovered = await discoverRunners();
  const runnerUnits = discovered.map((r) => r.unit);
  const units =
    unitMap ||
    (await queryUserUnits(runnerUnits, { maxAgeMs: active ? 4000 : 15_000 }));

  const scan = procScan || (active ? scanProcesses() : getLastProcScan());
  const workers = scan.workers || [];

  refreshJournalErrorsBatch(runnerUnits, active ? JOURNAL_ACTIVE_MS : JOURNAL_IDLE_MS);

  const uniqueApiPaths = [...new Set(discovered.map((r) => r.apiPath).filter(Boolean))];
  const ghByApiPath = new Map();
  for (const apiPath of uniqueApiPaths) {
    ghByApiPath.set(apiPath, getGitHubRunnersCached(apiPath));
  }

  const diagMinCheckMs = active ? DIAG_ACTIVE_MS : DIAG_IDLE_MS;

  const runners = await Promise.all(
    discovered.map(async (r) => {
      const unitInfo = units.get(r.unit) || getCachedUnit(r.unit);
      const service = {
        unit: r.unit,
        active: unitInfo.active,
        activeState: unitInfo.activeState,
        subState: unitInfo.subState,
        unitFileState: unitInfo.unitFileState,
        result: unitInfo.result,
        nRestarts: unitInfo.nRestarts,
        memoryBytes: unitInfo.memoryBytes,
        mainPid: unitInfo.mainPid,
      };

      const prefix = r.dir + path.sep;
      const worker = workers.find((w) => w.args.includes(prefix) || w.cwd.startsWith(prefix)) || null;
      const busy = Boolean(worker);
      const wasBusy = prevBusyByRunner.get(r.name) || false;
      prevBusyByRunner.set(r.name, busy);
      const jobFinished = wasBusy && !busy;

      const workDir = path.join(r.dir, r.workFolder);
      const [diag, workBytes] = await Promise.all([
        parseDiagLogsCached(r.dir, diagMinCheckMs),
        getWorkSizeSmart(r.name, workDir, { jobFinished }),
      ]);

      const journalErrors = journalBatchCache.byUnit.get(r.unit) || [];
      const ghScope = ghByApiPath.get(r.apiPath);
      const ghStatus = ghScope?.runners?.get(r.agentName) || null;
      const ghInfo = ghStatus && {
        ...ghStatus,
        offline: confirmGithubOffline(r.name, {
          serviceActive: service.active, status: ghStatus.status, sampleAt: ghScope.updatedAt,
        }),
      };

      return {
        name: r.name,
        agentName: r.agentName,
        repo: r.repo,
        scopeKind: r.scopeKind,
        service,
        state: classifyRunner(service, busy),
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

  return summarizeRunners(runners, remoteReports());
}

export function summarizeRunners(local, { rows, unavailable }) {
  const runners = [...local];
  const names = new Set(local.flatMap(r => [r.name, r.agentName]));
  for (const row of rows) {
    if (names.has(row.name)) continue;
    names.add(row.name);
    runners.push(row);
  }
  const alerts = unavailable.map(({ host, pcId }) => ({
    pcId,
    severity: 'warn', message: 'Runner data unavailable or stale for ' + host,
  }));
  let activeCount = 0;
  let busyCount = 0;
  let standbyCount = 0;
  let downCount = 0;
  let totalWorkBytes = 0;

  for (const r of runners) {
    if (r.service.active) activeCount += 1;
    if (r.state === 'standby') standbyCount += 1;
    if (r.state === 'down') {
      downCount += 1;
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
    if (r.github?.offline) {
      alerts.push({
        severity: 'warn',
        runner: r.name,
        message: `${r.name} reports ${r.github.status} on GitHub`,
      });
    }
  }

  return {
    runners,
    summary: {
      total: runners.length,
      active: activeCount,
      busy: busyCount,
      standby: standbyCount,
      down: downCount,
      totalWorkBytes,
    },
    alerts,
  };
}
