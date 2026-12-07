// Hardware telemetry:
// - Thermal sensors read directly from /sys/class/hwmon (zero subprocesses).
//   CPU temps (k10temp, ~0.07ms) are read every tick; slower PCIe/I2C sensors
//   (NVMe SMART ~48ms each, DDR5 DIMM SMBus, NIC) refresh every 30s in the
//   background so ticks stay sub-millisecond and NVMe drives aren't woken every 2s.
// - NVIDIA GPU uses a single persistent `nvidia-smi -l <interval>` child process
//   instead of spawning a new process every 2s (eliminating ~1,800 forks/hr and
//   NVML init kernel CPU). Interval adapts between 2s (active) and 10s (idle).
import { execFile, spawn } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const GPU_QUERY =
  'name,temperature.gpu,utilization.gpu,utilization.memory,memory.used,memory.total,power.draw,power.limit,fan.speed,pstate,driver_version';
const SLOW_SENSOR_MS = 30_000;

/* ---------- Persistent nvidia-smi stream ---------- */

let gpuState = { available: false };
let gpuUnavailable = false;
let gpuChild = null;
let gpuIntervalSec = 2;
let gpuRespawnTimer = null;
let gpuFailures = 0;
let gpuFirstSamplePromise = null;
let gpuResolveFirst = null;
let stopped = false;

function parseGpuCsvLine(line) {
  if (!line) return null;
  const parts = line.split(',').map((s) => s.trim());
  if (parts.length < 11) return null;
  const num = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  return {
    available: true,
    name: parts[0],
    tempC: num(parts[1]),
    utilPct: num(parts[2]),
    memUtilPct: num(parts[3]),
    memUsedMB: num(parts[4]),
    memTotalMB: num(parts[5]),
    powerDrawW: num(parts[6]),
    powerLimitW: num(parts[7]),
    fanPct: num(parts[8]),
    pstate: parts[9] || 'N/A',
    driver: parts[10] || 'N/A',
  };
}

function startGpuStream(intervalSec = gpuIntervalSec) {
  if (stopped || gpuUnavailable) return;
  gpuIntervalSec = intervalSec;
  if (gpuRespawnTimer) {
    clearTimeout(gpuRespawnTimer);
    gpuRespawnTimer = null;
  }
  if (gpuChild) {
    const old = gpuChild;
    gpuChild = null;
    try {
      old.kill('SIGTERM');
    } catch {}
  }

  let child;
  try {
    child = spawn(
      'nvidia-smi',
      [`--query-gpu=${GPU_QUERY}`, '--format=csv,noheader,nounits', '-l', String(intervalSec)],
      { stdio: ['ignore', 'pipe', 'ignore'] }
    );
  } catch {
    gpuUnavailable = true;
    gpuState = { available: false };
    gpuResolveFirst?.();
    return;
  }

  gpuChild = child;
  // Don't keep short-lived scripts/tests alive if the caller didn't stopHardware()
  child.unref?.();

  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      const parsed = parseGpuCsvLine(line);
      if (parsed) {
        gpuState = parsed;
        gpuFailures = 0;
        if (gpuResolveFirst) {
          const resolve = gpuResolveFirst;
          gpuResolveFirst = null;
          resolve();
        }
      }
    }
  });

  child.on('error', (err) => {
    if (err.code === 'ENOENT') {
      gpuUnavailable = true;
      gpuState = { available: false };
    }
    if (gpuChild === child) gpuChild = null;
    if (gpuResolveFirst) {
      const resolve = gpuResolveFirst;
      gpuResolveFirst = null;
      resolve();
    }
  });

  child.on('exit', () => {
    if (gpuChild !== child) return; // intentionally replaced
    gpuChild = null;
    if (gpuResolveFirst) {
      const resolve = gpuResolveFirst;
      gpuResolveFirst = null;
      resolve();
    }
    if (stopped || gpuUnavailable) return;
    gpuFailures += 1;
    const delay = Math.min(60_000, 2000 * 2 ** Math.min(5, gpuFailures - 1));
    gpuRespawnTimer = setTimeout(() => startGpuStream(gpuIntervalSec), delay);
    gpuRespawnTimer.unref?.();
  });
}

function ensureGpuStarted() {
  if (gpuUnavailable || stopped) return Promise.resolve();
  if (gpuChild) return gpuFirstSamplePromise || Promise.resolve();
  gpuFirstSamplePromise = new Promise((resolve) => {
    gpuResolveFirst = resolve;
    const t = setTimeout(() => {
      if (gpuResolveFirst) {
        const r = gpuResolveFirst;
        gpuResolveFirst = null;
        r();
      }
    }, 1500);
    t.unref?.();
  });
  startGpuStream(gpuIntervalSec);
  return gpuFirstSamplePromise;
}

export function setHardwareMode(active) {
  const targetInterval = active ? 2 : 10;
  if (targetInterval === gpuIntervalSec && gpuChild) return;
  gpuIntervalSec = targetInterval;
  if (gpuChild && !stopped && !gpuUnavailable) {
    startGpuStream(targetInterval);
  }
}

export function stopHardware() {
  stopped = true;
  if (gpuRespawnTimer) {
    clearTimeout(gpuRespawnTimer);
    gpuRespawnTimer = null;
  }
  if (gpuChild) {
    const child = gpuChild;
    gpuChild = null;
    try {
      child.kill('SIGTERM');
    } catch {}
  }
}

/* ---------- Direct /sys/class/hwmon thermal sensors ---------- */

let hwmonSensors = null; // null = not discovered yet; [] = none found
let slowSensorReadings = [];
let slowSensorsUpdatedAt = 0;
let slowSensorsInFlight = false;

function friendlyHwmonChip(name, hwmonDir) {
  if (name === 'k10temp' || name === 'coretemp' || name === 'zenpower') return 'CPU';
  if (name === 'nvme') {
    try {
      const devTarget = path.basename(fsSync.readlinkSync(path.join(hwmonDir, 'device')));
      return `nvme ${devTarget}`;
    } catch {
      return 'nvme';
    }
  }
  if (name.startsWith('spd5118')) return 'DDR5 DIMM';
  if (name.startsWith('r8169')) return 'NIC';
  return name;
}

function discoverHwmon() {
  const found = [];
  const root = '/sys/class/hwmon';
  let dirs;
  try {
    dirs = fsSync.readdirSync(root).sort();
  } catch {
    return found;
  }

  for (const h of dirs) {
    const dir = path.join(root, h);
    let rawName;
    try {
      rawName = fsSync.readFileSync(path.join(dir, 'name'), 'utf8').trim();
    } catch {
      continue;
    }
    const chip = friendlyHwmonChip(rawName, dir);
    const isFast = chip === 'CPU';

    let files;
    try {
      files = fsSync.readdirSync(dir).sort();
    } catch {
      continue;
    }

    for (const f of files) {
      if (!/^temp\d+_input$/.test(f)) continue;
      const base = f.slice(0, -'_input'.length);
      let label = base;
      try {
        const l = fsSync.readFileSync(path.join(dir, `${base}_label`), 'utf8').trim();
        if (l) label = l;
      } catch {}
      found.push({
        chip,
        label,
        file: path.join(dir, f),
        fast: isFast,
      });
    }
  }
  return found;
}

async function readSensorFile(s) {
  try {
    const raw = await fs.readFile(s.file, 'utf8');
    const milli = parseInt(raw, 10);
    if (!Number.isFinite(milli)) return null;
    return {
      chip: s.chip,
      label: s.label,
      tempC: Number((milli / 1000).toFixed(1)),
    };
  } catch (err) {
    if (err.code === 'ENOENT') hwmonSensors = null; // trigger re-discovery next tick
    return null;
  }
}

function refreshSlowSensors(slowList) {
  if (slowSensorsInFlight || !slowList.length) return;
  slowSensorsInFlight = true;
  Promise.all(slowList.map(readSensorFile))
    .then((rows) => {
      slowSensorReadings = rows.filter(Boolean);
      slowSensorsUpdatedAt = Date.now();
    })
    .finally(() => {
      slowSensorsInFlight = false;
    });
}

async function collectSensorsFallback() {
  try {
    const { stdout } = await execFileAsync('sensors', ['-j'], { timeout: 3000 });
    const raw = JSON.parse(stdout);
    const readings = [];
    for (const [chip, data] of Object.entries(raw)) {
      if (!data || typeof data !== 'object') continue;
      for (const [label, metrics] of Object.entries(data)) {
        if (!metrics || typeof metrics !== 'object') continue;
        for (const [k, v] of Object.entries(metrics)) {
          if (k.endsWith('_input') && k.startsWith('temp') && typeof v === 'number') {
            let friendlyChip = chip;
            if (chip.startsWith('k10temp')) friendlyChip = 'CPU';
            else if (chip.startsWith('nvme')) friendlyChip = chip.replace('-pci-', ' ');
            else if (chip.startsWith('spd5118')) friendlyChip = 'DDR5 DIMM';
            else if (chip.startsWith('r8169')) friendlyChip = 'NIC';
            readings.push({ chip: friendlyChip, label, tempC: Number(v.toFixed(1)) });
          }
        }
      }
    }
    return readings;
  } catch {
    return [];
  }
}

async function collectSensors() {
  if (hwmonSensors === null) {
    hwmonSensors = discoverHwmon();
  }
  if (!hwmonSensors.length) {
    return collectSensorsFallback();
  }

  const fastList = [];
  const slowList = [];
  for (let i = 0; i < hwmonSensors.length; i++) {
    const s = hwmonSensors[i];
    if (s.fast) fastList.push(s);
    else slowList.push(s);
  }

  const now = Date.now();
  if (slowList.length && now - slowSensorsUpdatedAt >= SLOW_SENSOR_MS) {
    if (slowSensorsUpdatedAt === 0) {
      // Prime slow sensors on first boot asynchronously so tick 1 stays instant
      refreshSlowSensors(slowList);
    } else {
      refreshSlowSensors(slowList);
    }
  }

  const fastReadings = (await Promise.all(fastList.map(readSensorFile))).filter(Boolean);
  return [...fastReadings, ...slowSensorReadings];
}

export async function collectHardware() {
  const [, sensors] = await Promise.all([ensureGpuStarted(), collectSensors()]);
  return { gpu: gpuState, sensors };
}
