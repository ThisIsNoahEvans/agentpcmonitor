// Serialized, low-priority `du` queue shared across storage and runner collectors.
// Running one `du` at a time under idle I/O + lowest CPU priority eliminates the
// parallel I/O storms and multi-hundred-MB page-cache spikes caused by concurrent scans.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const HAS_IONICE = fs.existsSync('/usr/bin/ionice');
const HAS_NICE = fs.existsSync('/usr/bin/nice');
const INTER_JOB_PAUSE_MS = 100;

export function buildDuCommand(
  targetPath,
  {
    platform = process.platform,
    hasIonice = HAS_IONICE,
    hasNice = HAS_NICE,
  } = {}
) {
  // Linux GNU `du` supports `-sb` (apparent size in bytes); macOS/BSD `du` rejects `-b`,
  // so use POSIX `-sk` (1024-byte blocks, overriding BLOCKSIZE) on non-Linux hosts.
  const isLinux = platform === 'linux';
  const duArgs = isLinux ? ['-sb', '--', targetPath] : ['-sk', '--', targetPath];
  const unitMultiplier = isLinux ? 1 : 1024;
  if (hasIonice && hasNice) {
    return {
      cmd: '/usr/bin/ionice',
      args: ['-c', '3', '/usr/bin/nice', '-n', '19', 'du', ...duArgs],
      unitMultiplier,
    };
  }
  if (hasNice) {
    return {
      cmd: '/usr/bin/nice',
      args: ['-n', '19', 'du', ...duArgs],
      unitMultiplier,
    };
  }
  return { cmd: 'du', args: duArgs, unitMultiplier };
}

export function parseDuOutput(stdout, unitMultiplier = 1) {
  const match = String(stdout ?? '').trim().match(/^(\d+)(?:\s|$)/);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value < 0) return null;
  return value * unitMultiplier;
}

export async function execDu(
  targetPath,
  {
    timeoutMs = 30_000,
    platform = process.platform,
    hasIonice = HAS_IONICE,
    hasNice = HAS_NICE,
    execFileFn = execFileAsync,
  } = {}
) {
  const { cmd, args, unitMultiplier } = buildDuCommand(targetPath, {
    platform,
    hasIonice,
    hasNice,
  });
  const { stdout } = await execFileFn(cmd, args, { timeout: timeoutMs });
  const bytes = parseDuOutput(stdout, unitMultiplier);
  if (bytes === null) {
    const err = new Error(`Unexpected du output for ${targetPath}`);
    err.code = 'EDU_PARSE';
    err.stdout = stdout;
    throw err;
  }
  return bytes;
}

export function createDuQueue({
  platform = process.platform,
  hasIonice = HAS_IONICE,
  hasNice = HAS_NICE,
  execFileFn = execFileAsync,
  interJobPauseMs = INTER_JOB_PAUSE_MS,
  onError = null,
} = {}) {
  const highQueue = [];
  const lowQueue = [];
  const pendingByKey = new Map(); // key -> Promise<number>
  let running = false;

  async function drain() {
    if (running) return;
    running = true;
    try {
      while (highQueue.length || lowQueue.length) {
        const job = highQueue.shift() || lowQueue.shift();
        try {
          const bytes = await execDu(job.targetPath, {
            timeoutMs: job.timeoutMs,
            platform,
            hasIonice,
            hasNice,
            execFileFn,
          });
          job.resolve(bytes);
        } catch (err) {
          if (typeof onError === 'function') {
            try {
              onError(err, job.targetPath);
            } catch {}
          }
          job.resolve(0);
        } finally {
          pendingByKey.delete(job.key);
        }
        if (interJobPauseMs > 0 && (highQueue.length || lowQueue.length)) {
          await new Promise((r) => setTimeout(r, interJobPauseMs));
        }
      }
    } finally {
      running = false;
    }
  }

  return function queueDuBytes(targetPath, { priority = 'low', timeoutMs = 30_000 } = {}) {
    const key = targetPath;
    const existing = pendingByKey.get(key);
    if (existing) return existing;

    let resolve;
    const promise = new Promise((r) => {
      resolve = r;
    });
    pendingByKey.set(key, promise);
    const job = { key, targetPath, timeoutMs, resolve };
    if (priority === 'high') highQueue.push(job);
    else lowQueue.push(job);
    drain();
    return promise;
  };
}

export const queueDuBytes = createDuQueue();
