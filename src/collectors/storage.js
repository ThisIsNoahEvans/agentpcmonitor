// Storage telemetry:
// - Filesystem usage read natively via /proc/mounts + fs.statfs() (~0.25ms, 0 forks)
//   instead of spawning `df -B1 -T` every 2s.
// - Directory breakdown runs sequentially via the low-priority `duQueue`
//   (ionice -c 3 nice -n 19) every 15m active / 30m idle (instead of 11 parallel `du`
//   every 60s), with last-known breakdown persisted across restarts.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expandHome } from '../env.js';
import { refreshDockerDf } from './docker.js';
import { queueDuBytes } from './duQueue.js';

const execFileAsync = promisify(execFile);
const HOME = os.homedir();
const T3_HOME = expandHome(process.env.T3CODE_HOME) || path.join(HOME, '.t3');
const RUNNERS_DIR = expandHome(process.env.APM_RUNNERS_DIR) || path.join(HOME, 'actions-runner');
const T3_TMP_DIR = expandHome(process.env.APM_T3_TMP_DIR) || '/var/tmp/t3-tmp';
const DEV_DIR = expandHome(process.env.APM_DEV_DIR) || path.join(HOME, 'dev');
const CODEX_DIR = expandHome(process.env.CODEX_HOME) || path.join(HOME, '.codex');
const GO_CACHE_DIR = expandHome(process.env.APM_GO_CACHE_DIR) || '/var/tmp/go-cache';
const EXTRA_MOUNT = process.env.APM_EXTRA_MOUNT ? expandHome(process.env.APM_EXTRA_MOUNT) : '';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HYGIENE_SCRIPT = path.resolve(__dirname, '../../scripts/storage-hygiene.py');
const CACHE_FILE = path.join(HOME, '.cache', 'agentpcmonitor', 'storage-breakdown.json');

const BREAKDOWN_ACTIVE_MS = 15 * 60_000;
const BREAKDOWN_IDLE_MS = 30 * 60_000;
const MOUNTS_TTL_MS = 15_000;

const TARGETS = [
  { key: 't3-worktrees', label: 'T3 Worktrees', path: path.join(T3_HOME, 'worktrees'), category: 't3' },
  { key: 'gh-runners', label: `GitHub Runners (${RUNNERS_DIR})`, path: RUNNERS_DIR, category: 'runner' },
  { key: 'android-sdk', label: 'Android SDK (~/Android/Sdk)', path: path.join(HOME, 'Android', 'Sdk'), category: 'sdk' },
  { key: 't3-userdata', label: 'T3 Userdata & Logs', path: path.join(T3_HOME, 'userdata'), category: 't3' },
  { key: 't3-tmp', label: `T3 Temp (${T3_TMP_DIR})`, path: T3_TMP_DIR, category: 'cache' },
  { key: 'dev', label: `Dev Repos (${DEV_DIR})`, path: DEV_DIR, category: 'code' },
  { key: 'codex', label: `Codex (${CODEX_DIR})`, path: CODEX_DIR, category: 'agent' },
  { key: 'bun', label: 'Bun Cache (~/.bun)', path: path.join(HOME, '.bun'), category: 'cache' },
  { key: 'npm', label: 'npm Cache (~/.npm)', path: path.join(HOME, '.npm'), category: 'cache' },
  { key: 'cache', label: 'User Cache (~/.cache)', path: path.join(HOME, '.cache'), category: 'cache' },
  { key: 'go-cache', label: `Go Cache (${GO_CACHE_DIR})`, path: GO_CACHE_DIR, category: 'cache' },
];

let cachedMounts = [];
let mountsUpdatedAt = 0;

let cachedBreakdown = null;
let breakdownUpdatedAt = 0;
let breakdownInFlight = null;
let onCleanupHook = null;

// Load persisted breakdown on startup so restarts don't blank the UI or storm disk immediately
try {
  const saved = JSON.parse(await fs.readFile(CACHE_FILE, 'utf8'));
  if (Array.isArray(saved?.breakdown) && saved.breakdown.length && Number.isFinite(saved.updatedAt)) {
    cachedBreakdown = saved.breakdown;
    breakdownUpdatedAt = saved.updatedAt;
  }
} catch {}

async function saveBreakdownCache(breakdown, updatedAt) {
  try {
    await fs.mkdir(path.dirname(CACHE_FILE), { recursive: true });
    await fs.writeFile(CACHE_FILE, JSON.stringify({ breakdown, updatedAt }));
  } catch {}
}

export function setOnCleanupHook(fn) {
  onCleanupHook = fn;
}

function unescapeMountField(s) {
  return s.replace(/\\([0-7]{3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)));
}

async function getRelevantMounts() {
  const now = Date.now();
  if (cachedMounts.length && now - mountsUpdatedAt < MOUNTS_TTL_MS) {
    return cachedMounts;
  }
  try {
    const raw = await fs.readFile('/proc/mounts', 'utf8');
    const byDevice = new Map();
    const list = [];

    for (const line of raw.split('\n')) {
      if (!line) continue;
      const parts = line.split(' ');
      if (parts.length < 3) continue;
      const fsName = unescapeMountField(parts[0]);
      const mount = unescapeMountField(parts[1]);
      const fstype = parts[2];

      if (fstype === 'squashfs' || fstype === 'devtmpfs' || fstype === 'efivarfs') continue;
      if (mount.startsWith('/snap/') || mount.startsWith('/run/credentials')) continue;
      if (!['/', '/tmp', '/boot/efi'].includes(mount) && !fsName.startsWith('/dev/')) continue;

      const entry = { filesystem: fsName, type: fstype, mount };
      if (fsName.startsWith('/dev/')) {
        const existing = byDevice.get(fsName);
        if (
          !existing ||
          mount === '/' ||
          (EXTRA_MOUNT && mount === EXTRA_MOUNT) ||
          (existing.mount !== '/' && (!EXTRA_MOUNT || existing.mount !== EXTRA_MOUNT) && mount.length < existing.mount.length)
        ) {
          byDevice.set(fsName, entry);
        }
      } else if (!list.some((x) => x.mount === mount)) {
        list.push(entry);
      }
    }

    list.push(...byDevice.values());
    cachedMounts = list;
    mountsUpdatedAt = now;
    return list;
  } catch {
    return cachedMounts;
  }
}

async function collectFilesystems() {
  const mounts = await getRelevantMounts();
  const entries = await Promise.all(
    mounts.map(async (m) => {
      try {
        const st = await fs.statfs(m.mount);
        const bsize = Number(st.bsize) || 4096;
        const total = Number(st.blocks) * bsize;
        const free = Number(st.bfree) * bsize;
        const avail = Number(st.bavail) * bsize;
        const used = Math.max(0, total - free);
        return {
          filesystem: m.filesystem,
          type: m.type,
          mount: m.mount,
          totalBytes: total,
          usedBytes: used,
          availBytes: avail,
          usedPct: total > 0 ? Number(((used / total) * 100).toFixed(1)) : 0,
        };
      } catch {
        return null;
      }
    })
  );

  const filesystems = entries.filter(Boolean);
  filesystems.sort((a, b) => {
    const rank = (m) => (m === '/' ? 0 : EXTRA_MOUNT && m === EXTRA_MOUNT ? 1 : m === '/tmp' ? 2 : 3);
    const ra = rank(a.mount);
    const rb = rank(b.mount);
    if (ra !== rb) return ra - rb;
    return b.totalBytes - a.totalBytes;
  });
  return filesystems;
}

export async function refreshStorageBreakdown({ priority = 'low' } = {}) {
  if (breakdownInFlight) return breakdownInFlight;
  breakdownInFlight = (async () => {
    try {
      const results = [];
      for (const t of TARGETS) {
        const bytes = await queueDuBytes(t.path, { priority, timeoutMs: 45_000 });
        results.push({ ...t, bytes });
      }
      results.sort((a, b) => b.bytes - a.bytes);
      cachedBreakdown = results;
      breakdownUpdatedAt = Date.now();
      await saveBreakdownCache(results, breakdownUpdatedAt);
      return results;
    } finally {
      breakdownInFlight = null;
    }
  })();
  return breakdownInFlight;
}

export async function collectStorage({ active = true } = {}) {
  const filesystems = await collectFilesystems();
  const ttl = active ? BREAKDOWN_ACTIVE_MS : BREAKDOWN_IDLE_MS;
  const stale = !cachedBreakdown || Date.now() - breakdownUpdatedAt > ttl;
  if (stale && !breakdownInFlight) {
    refreshStorageBreakdown({ priority: 'low' }).catch(() => {});
  }
  return {
    filesystems,
    breakdown: cachedBreakdown || [],
    breakdownUpdatedAt,
    scanning: Boolean(breakdownInFlight),
  };
}

export async function runSafeCleanup(dryRun = false, { env = process.env } = {}) {
  const args = [HYGIENE_SCRIPT, '--json'];
  if (dryRun) args.push('--dry-run');
  const { stdout } = await execFileAsync('python3', args, { timeout: 60_000, env });
  const result = JSON.parse(stdout);
  if (!dryRun) {
    onCleanupHook?.();
    refreshDockerDf(true);
    refreshStorageBreakdown({ priority: 'high' }).catch(() => {});
  }
  return result;
}
