// Batched `systemctl --user show` collector.
// Replaces 9 separate `systemctl` subprocesses per 2s tick (t3code + 8 runners)
// with a single batched call shared across collectors with configurable TTL.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const PROPS = 'Id,ActiveState,SubState,UnitFileState,Result,NRestarts,MainPID,MemoryCurrent,TasksCurrent,CPUUsageNSec';

const unitCache = new Map(); // unit -> parsed status
let lastBatchAt = 0;
let lastUnitsKey = '';
let inFlight = null;

function emptyUnit(unit) {
  return {
    unit,
    active: false,
    activeState: 'unknown',
    state: 'unknown',
    subState: 'unknown',
    unitFileState: 'unknown',
    result: 'unknown',
    nRestarts: 0,
    memoryBytes: 0,
    mainPid: null,
    tasks: 0,
    cpuTimeSec: 0,
  };
}

export function parseSystemctlBatch(stdout, requestedUnits = []) {
  const result = new Map();
  const blocks = stdout.split(/\n\n+/);
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i].trim();
    if (!block) continue;
    const props = {};
    for (const line of block.split('\n')) {
      const idx = line.indexOf('=');
      if (idx > 0) props[line.slice(0, idx)] = line.slice(idx + 1).trim();
    }
    const unit = props.Id || requestedUnits[i];
    if (!unit) continue;
    const mem = Number(props.MemoryCurrent);
    const restarts = Number(props.NRestarts);
    const tasks = Number(props.TasksCurrent);
    const cpuSec = Number(props.CPUUsageNSec) / 1e9;
    result.set(unit, {
      unit,
      active: props.ActiveState === 'active',
      activeState: props.ActiveState || 'unknown',
      state: props.ActiveState || 'unknown',
      subState: props.SubState || 'unknown',
      unitFileState: props.UnitFileState || 'unknown',
      result: props.Result || 'unknown',
      nRestarts: Number.isFinite(restarts) ? restarts : 0,
      memoryBytes: Number.isFinite(mem) ? mem : 0,
      mainPid: Number(props.MainPID) || null,
      tasks: Number.isFinite(tasks) ? tasks : 0,
      cpuTimeSec: Number.isFinite(cpuSec) ? Math.round(cpuSec) : 0,
    });
  }
  return result;
}

export async function queryUserUnits(units, { maxAgeMs = 4000, force = false } = {}) {
  const uniqueUnits = [...new Set(units)].sort();
  if (!uniqueUnits.length) return new Map();

  const key = uniqueUnits.join(',');
  const now = Date.now();
  const hasAll = uniqueUnits.every((u) => unitCache.has(u));
  if (!force && hasAll && key === lastUnitsKey && now - lastBatchAt < maxAgeMs) {
    return unitCache;
  }

  if (inFlight && key === lastUnitsKey) {
    await inFlight;
    return unitCache;
  }

  lastUnitsKey = key;
  inFlight = (async () => {
    try {
      const { stdout } = await execFileAsync(
        'systemctl',
        ['--user', 'show', ...uniqueUnits, `--property=${PROPS}`],
        { timeout: 4000, maxBuffer: 1024 * 1024 }
      );
      const parsed = parseSystemctlBatch(stdout, uniqueUnits);
      for (const u of uniqueUnits) {
        unitCache.set(u, parsed.get(u) || emptyUnit(u));
      }
      lastBatchAt = Date.now();
    } catch {
      for (const u of uniqueUnits) {
        if (!unitCache.has(u)) unitCache.set(u, emptyUnit(u));
      }
      lastBatchAt = Date.now();
    } finally {
      inFlight = null;
    }
  })();

  await inFlight;
  return unitCache;
}

export function getCachedUnit(unit) {
  return unitCache.get(unit) || emptyUnit(unit);
}
