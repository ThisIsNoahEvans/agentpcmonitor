import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const HOME = os.homedir();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HYGIENE_SCRIPT = path.resolve(__dirname, '../../scripts/storage-hygiene.py');

let cachedBreakdown = null;
let breakdownUpdatedAt = 0;
let breakdownInFlight = null;

async function collectFilesystems() {
  try {
    const { stdout } = await execFileAsync('df', ['-B1', '-T'], { timeout: 3000 });
    const byDevice = new Map();
    const filesystems = [];
    for (const line of stdout.split('\n').slice(1)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 7) continue;
      const [fsName, fstype, totalStr, usedStr, availStr, pctStr, mount] = parts;
      if (fstype === 'squashfs' || fstype === 'devtmpfs' || fstype === 'efivarfs') continue;
      if (mount.startsWith('/snap/') || mount.startsWith('/run/credentials')) continue;
      if (!['/', '/tmp', '/boot/efi'].includes(mount) && !fsName.startsWith('/dev/')) continue;
      const total = Number(totalStr) || 0;
      const used = Number(usedStr) || 0;
      const avail = Number(availStr) || 0;
      const entry = {
        filesystem: fsName,
        type: fstype,
        mount,
        totalBytes: total,
        usedBytes: used,
        availBytes: avail,
        usedPct: total > 0 ? Number(((used / total) * 100).toFixed(1)) : Number(pctStr.replace('%', '')) || 0,
      };
      if (fsName.startsWith('/dev/')) {
        const existing = byDevice.get(fsName);
        if (
          !existing ||
          mount === '/' ||
          mount === '/mnt/ubuntu-dev' ||
          (existing.mount !== '/' && existing.mount !== '/mnt/ubuntu-dev' && mount.length < existing.mount.length)
        ) {
          byDevice.set(fsName, entry);
        }
      } else {
        filesystems.push(entry);
      }
    }
    filesystems.push(...byDevice.values());
    // Sort `/` first, then `/mnt/ubuntu-dev`, then `/tmp`, then others
    filesystems.sort((a, b) => {
      const rank = (m) => (m === '/' ? 0 : m === '/mnt/ubuntu-dev' ? 1 : m === '/tmp' ? 2 : 3);
      const ra = rank(a.mount);
      const rb = rank(b.mount);
      if (ra !== rb) return ra - rb;
      return b.totalBytes - a.totalBytes;
    });
    return filesystems;
  } catch {
    return [];
  }
}

async function duBytes(targetPath) {
  try {
    const { stdout } = await execFileAsync('du', ['-sb', targetPath], { timeout: 15000 });
    const first = stdout.trim().split(/\s+/)[0];
    return Number(first) || 0;
  } catch {
    return 0;
  }
}

export async function refreshStorageBreakdown() {
  if (breakdownInFlight) return breakdownInFlight;
  breakdownInFlight = (async () => {
    const targets = [
      { key: 't3-worktrees', label: 'T3 Worktrees', path: path.join(HOME, '.t3', 'worktrees'), category: 't3' },
      { key: 'gh-runners', label: 'GitHub Runners (~/actions-runner)', path: path.join(HOME, 'actions-runner'), category: 'runner' },
      { key: 'android-sdk', label: 'Android SDK (~/Android/Sdk)', path: path.join(HOME, 'Android', 'Sdk'), category: 'sdk' },
      { key: 't3-userdata', label: 'T3 Userdata & Logs', path: path.join(HOME, '.t3', 'userdata'), category: 't3' },
      { key: 't3-tmp', label: 'T3 Temp (/var/tmp/t3-tmp)', path: '/var/tmp/t3-tmp', category: 'cache' },
      { key: 'dev', label: 'Dev Repos (~/dev)', path: path.join(HOME, 'dev'), category: 'code' },
      { key: 'codex', label: 'Codex (~/.codex)', path: path.join(HOME, '.codex'), category: 'agent' },
      { key: 'bun', label: 'Bun Cache (~/.bun)', path: path.join(HOME, '.bun'), category: 'cache' },
      { key: 'npm', label: 'npm Cache (~/.npm)', path: path.join(HOME, '.npm'), category: 'cache' },
      { key: 'cache', label: 'User Cache (~/.cache)', path: path.join(HOME, '.cache'), category: 'cache' },
      { key: 'go-cache', label: 'Go Cache (/var/tmp/go-cache)', path: '/var/tmp/go-cache', category: 'cache' },
    ];

    const results = await Promise.all(
      targets.map(async (t) => ({
        ...t,
        bytes: await duBytes(t.path),
      }))
    );

    results.sort((a, b) => b.bytes - a.bytes);
    cachedBreakdown = results;
    breakdownUpdatedAt = Date.now();
    breakdownInFlight = null;
    return results;
  })();
  return breakdownInFlight;
}

export async function collectStorage() {
  const filesystems = await collectFilesystems();
  const stale = !cachedBreakdown || Date.now() - breakdownUpdatedAt > 60_000;
  if (stale && !breakdownInFlight) {
    // Trigger async refresh without blocking fast telemetry tick
    refreshStorageBreakdown().catch(() => {});
  }
  return {
    filesystems,
    breakdown: cachedBreakdown || [],
    breakdownUpdatedAt,
    scanning: Boolean(breakdownInFlight),
  };
}

export async function runSafeCleanup(dryRun = false) {
  const args = [HYGIENE_SCRIPT, '--json'];
  if (dryRun) args.push('--dry-run');
  const { stdout } = await execFileAsync('python3', args, { timeout: 60_000 });
  const result = JSON.parse(stdout);
  if (!dryRun) {
    // Refresh storage breakdown after cleanup
    refreshStorageBreakdown().catch(() => {});
  }
  return result;
}
