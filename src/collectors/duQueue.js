// Serialized, low-priority `du -sb` queue shared across storage and runner collectors.
// Running one `du` at a time under idle I/O + lowest CPU priority eliminates the
// parallel I/O storms and multi-hundred-MB page-cache spikes caused by concurrent scans.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const HAS_IONICE = fs.existsSync('/usr/bin/ionice');
const HAS_NICE = fs.existsSync('/usr/bin/nice');
const INTER_JOB_PAUSE_MS = 100;

const highQueue = [];
const lowQueue = [];
const pendingByKey = new Map(); // key -> Promise<number>
let running = false;

function buildDuCommand(targetPath) {
  if (HAS_IONICE && HAS_NICE) {
    return { cmd: '/usr/bin/ionice', args: ['-c', '3', '/usr/bin/nice', '-n', '19', 'du', '-sb', targetPath] };
  }
  if (HAS_NICE) {
    return { cmd: '/usr/bin/nice', args: ['-n', '19', 'du', '-sb', targetPath] };
  }
  return { cmd: 'du', args: ['-sb', targetPath] };
}

async function execDu(targetPath, timeoutMs) {
  const { cmd, args } = buildDuCommand(targetPath);
  try {
    const { stdout } = await execFileAsync(cmd, args, { timeout: timeoutMs });
    const first = stdout.trim().split(/\s+/)[0];
    return Number(first) || 0;
  } catch {
    return 0;
  }
}

async function drain() {
  if (running) return;
  running = true;
  try {
    while (highQueue.length || lowQueue.length) {
      const job = highQueue.shift() || lowQueue.shift();
      try {
        const bytes = await execDu(job.targetPath, job.timeoutMs);
        job.resolve(bytes);
      } catch {
        job.resolve(0);
      } finally {
        pendingByKey.delete(job.key);
      }
      if (highQueue.length || lowQueue.length) {
        await new Promise((r) => setTimeout(r, INTER_JOB_PAUSE_MS));
      }
    }
  } finally {
    running = false;
  }
}

export function queueDuBytes(targetPath, { priority = 'low', timeoutMs = 30_000 } = {}) {
  const key = targetPath;
  const existing = pendingByKey.get(key);
  if (existing) return existing;

  const promise = new Promise((resolve) => {
    const job = { key, targetPath, timeoutMs, resolve };
    if (priority === 'high') highQueue.push(job);
    else lowQueue.push(job);
    drain();
  });
  pendingByKey.set(key, promise);
  return promise;
}
