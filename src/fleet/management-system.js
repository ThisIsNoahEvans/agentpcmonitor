// Real operating-system dependencies for src/fleet/management.js.
// Every command is a fixed argv run with execFile (never a shell), and every
// argument that varies is validated by management.js before it reaches here.
import { execFile } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
export const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

async function exec(cmd, args, timeout = 30_000) {
  const { stdout } = await run(cmd, args, { timeout, maxBuffer: 2 * 1024 * 1024, windowsHide: true });
  return String(stdout);
}

/** Processes on Linux and macOS via ps (fixed columns; lstart is five tokens). */
export async function listProcesses() {
  if (process.platform === 'win32') return null;
  const out = await exec('ps', ['-A', '-o', 'pid=,uid=,pcpu=,rss=,lstart=,comm='], 8000);
  const rows = [];
  for (const line of out.split('\n')) {
    const p = line.trim().split(/\s+/);
    if (p.length < 10) continue;
    const pid = Number(p[0]);
    if (!Number.isInteger(pid)) continue;
    rows.push({
      pid,
      uid: Number(p[1]),
      cpu: Number(p[2]) || 0,
      rssKb: Number(p[3]) || 0,
      start: p.slice(4, 9).join(' '),
      comm: path.basename(p.slice(9).join(' ')).slice(0, 60),
    });
  }
  return rows;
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

export async function restartService(name) {
  if (process.platform === 'linux') return exec('systemctl', ['--user', 'restart', '--', name]);
  if (process.platform === 'darwin') return exec('launchctl', ['kickstart', '-k', `gui/${process.getuid()}/${name}`]);
  throw new Error('Service restarts are not supported on this OS');
}

/** Walk a cleanup root without following symlinks; files only, bounded. */
export async function scanFiles(root, { olderThanMs, limit = 5000, maxDepth = 8 }) {
  const files = [];
  let truncated = false;
  async function walk(dir, depth) {
    if (depth > maxDepth || files.length >= limit) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (files.length >= limit) {
        truncated = true;
        return;
      }
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) await walk(full, depth + 1);
      else if (e.isFile()) {
        try {
          const st = await fs.lstat(full);
          if (st.mtimeMs <= olderThanMs) files.push({ rel: path.relative(root, full), size: st.size, mtimeMs: Math.floor(st.mtimeMs) });
        } catch {}
      }
    }
  }
  await walk(root, 0);
  return { files, truncated };
}

export async function statFile(file) {
  try {
    const st = await fs.lstat(file);
    return { isFile: st.isFile(), size: st.size, mtimeMs: Math.floor(st.mtimeMs) };
  } catch {
    return null;
  }
}

export const realpath = (p) => fs.realpath(p);
export const removeFile = (file) => fs.unlink(file);

export const git = (args, timeout = 60_000) => exec('git', ['-C', REPO_DIR, ...args], timeout);

export const runTask = (cmd, args) => exec(cmd, args, 10 * 60_000);

/** Wake-on-LAN magic packet: 6 x 0xFF then the MAC 16 times, UDP broadcast. */
export function sendMagicPacket(mac, broadcast = '255.255.255.255', port = 9) {
  const bytes = Buffer.from(mac.replace(/[:-]/g, ''), 'hex');
  const packet = Buffer.concat([Buffer.alloc(6, 0xff), ...Array(16).fill(bytes)]);
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    sock.once('error', (err) => {
      sock.close();
      reject(err);
    });
    sock.bind(() => {
      sock.setBroadcast(true);
      sock.send(packet, port, broadcast, (err) => {
        sock.close();
        err ? reject(err) : resolve();
      });
    });
  });
}

export function systemDeps() {
  return {
    platform: process.platform,
    uid: typeof process.getuid === 'function' ? process.getuid() : null,
    selfPid: process.pid,
    parentPid: process.ppid,
    home: os.homedir(),
    repoDir: REPO_DIR,
    listProcesses,
    signal,
    isAlive,
    restartService,
    scanFiles,
    statFile,
    realpath,
    removeFile,
    git,
    runTask,
    sendMagicPacket,
  };
}
