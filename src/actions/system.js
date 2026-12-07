// Real (non-test) dependencies for actions: /proc, systemctl and docker.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export function procInfo(pid) {
  try {
    const uid = fs.statSync(`/proc/${pid}`).uid;
    const comm = fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
    return { uid, comm };
  } catch {
    return null;
  }
}

export function signal(pid, sig) {
  process.kill(pid, sig);
}

export function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

export async function restartUserUnit(unit) {
  await execFileAsync('systemctl', ['--user', 'restart', unit], { timeout: 30_000 });
}

export async function pruneDockerBuilderCache() {
  const { stdout } = await execFileAsync('docker', ['builder', 'prune', '--force'], { timeout: 120_000 });
  return stdout;
}

export async function unitMainPid(unit) {
  try {
    const { stdout } = await execFileAsync('systemctl', ['--user', 'show', unit, '--property=MainPID', '--value'], { timeout: 4000 });
    return Number(stdout.trim()) || 0;
  } catch {
    return 0;
  }
}
