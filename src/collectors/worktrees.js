// Per-worktree resource attribution and a read-only orphan report for T3 worktrees
// (<T3_HOME>/worktrees/<project>/<name>). Never modifies anything; T3 owns worktree management.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expandHome } from '../env.js';
import { queueDuBytes } from './duQueue.js';
import { parseProcStat } from './procScan.js';

const execFileAsync = promisify(execFile);
const CLK_TCK = 100;
const T3_HOME = expandHome(process.env.T3CODE_HOME) || path.join(os.homedir(), '.t3');
export const WORKTREES_ROOT = path.join(T3_HOME, 'worktrees');
const STATE_DB = expandHome(process.env.T3_STATE_DB) || path.join(T3_HOME, 'userdata', 'statev2.sqlite');
const STALE_DAYS = Number(process.env.WORKTREE_STALE_DAYS) || 14;
const GIT_TTL_MS = 60_000;
const DU_TTL_MS = 10 * 60_000;
const COLLECT_TTL_MS = 10_000;

/** Map a process cwd to its owning worktree, or null when it is outside any worktree. */
export function mapCwdToWorktree(cwd, root = WORKTREES_ROOT) {
  if (!cwd) return null;
  const rel = path.relative(root, cwd);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const [project, name] = rel.split(path.sep);
  if (!project || !name) return null;
  return { project, name, key: `${project}/${name}` };
}

/** Orphan rules. Pure: all inputs gathered elsewhere. */
export function evaluateOrphan(info, { staleDays = STALE_DAYS } = {}) {
  const reasons = [];
  if (info.active) return { orphan: false, reasons, safeToRemove: false, hint: 'In use by running processes' };
  if (info.liveThread === true) return { orphan: false, reasons, safeToRemove: false, hint: 'In use by a T3 thread' };
  if (info.liveThread === false) reasons.push('no matching live T3 thread');
  if (info.branchMerged) reasons.push('branch merged into default branch');
  if (info.detached) reasons.push('detached HEAD');
  if (info.ageDays != null && info.ageDays >= staleDays) reasons.push(`untouched for ${Math.floor(info.ageDays)} days`);
  const orphan = reasons.length > 0;
  const safeToRemove = orphan && info.clean === true && info.unpushed === 0;
  let hint = '';
  if (orphan) {
    if (safeToRemove) hint = 'Clean tree, nothing unpushed: safe to remove';
    else {
      const why = [];
      if (info.clean === false) why.push('uncommitted changes');
      if (info.unpushed == null || info.clean == null) why.push('git state unknown');
      else if (info.unpushed > 0) why.push(`${info.unpushed} unpushed commit${info.unpushed === 1 ? '' : 's'}`);
      hint = `Not safe: ${why.join(', ') || 'check manually'}`;
    }
  }
  return { orphan, reasons, safeToRemove, hint };
}

/** Inodes of LISTEN sockets (state 0A) from /proc/net/tcp{,6} text, with port. */
export function parseListeningSockets(text) {
  const out = [];
  for (const line of text.split('\n').slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 10 || f[3] !== '0A') continue;
    const port = parseInt(f[1].split(':')[1], 16);
    if (port && f[9] !== '0') out.push({ port, inode: f[9] });
  }
  return out;
}

function readListeners() {
  const byInode = new Map();
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    try {
      for (const s of parseListeningSockets(fs.readFileSync(f, 'utf8'))) byInode.set(s.inode, s.port);
    } catch {}
  }
  return byInode;
}

function portsForPid(pid, byInode) {
  const ports = new Set();
  if (!byInode.size) return ports;
  try {
    for (const fd of fs.readdirSync(`/proc/${pid}/fd`)) {
      try {
        const m = fs.readlinkSync(`/proc/${pid}/fd/${fd}`).match(/^socket:\[(\d+)\]$/);
        if (m && byInode.has(m[1])) ports.add(byInode.get(m[1]));
      } catch {}
    }
  } catch {}
  return ports;
}

// Per-process cpu tick history for delta CPU% (own state; procScan only tracks agents' cwd).
const prevTicks = new Map(); // `${pid}:${start}` -> { ticks, ts }

function scanProcessesByWorktree(root) {
  const now = Date.now();
  const listeners = readListeners();
  const acc = new Map(); // key -> { cpuPct, rssBytes, procs, ports:Set }
  const seen = new Set();
  let entries = [];
  try { entries = fs.readdirSync('/proc'); } catch {}
  for (const e of entries) {
    const c0 = e.charCodeAt(0);
    if (c0 < 48 || c0 > 57) continue;
    let cwd;
    try { cwd = fs.readlinkSync(`/proc/${e}/cwd`); } catch { continue; }
    const wt = mapCwdToWorktree(cwd, root);
    if (!wt) continue;
    let p;
    try { p = parseProcStat(fs.readFileSync(`/proc/${e}/stat`, 'utf8')); } catch { continue; }
    if (!p) continue;
    const k = `${p.pid}:${p.startTime}`;
    seen.add(k);
    const prev = prevTicks.get(k);
    let cpuPct = 0;
    if (prev && now - prev.ts > 50) cpuPct = (Math.max(0, p.cpuTicks - prev.ticks) / (((now - prev.ts) / 1000) * CLK_TCK)) * 100;
    prevTicks.set(k, { ticks: p.cpuTicks, ts: now });
    const a = acc.get(wt.key) || { cpuPct: 0, rssBytes: 0, procs: 0, ports: new Set() };
    a.cpuPct += cpuPct;
    a.rssBytes += p.rssBytes;
    a.procs += 1;
    for (const port of portsForPid(p.pid, listeners)) a.ports.add(port);
    acc.set(wt.key, a);
  }
  for (const k of prevTicks.keys()) if (!seen.has(k)) prevTicks.delete(k);
  return acc;
}

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { timeout: 10_000 });
  return stdout.trim();
}

async function readGitInfo(dir) {
  const info = { branch: null, detached: false, clean: null, unpushed: null, branchMerged: false, lastCommitTs: null, gitMtimeMs: null };
  try {
    const branch = await git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
    info.detached = branch === 'HEAD';
    info.branch = info.detached ? null : branch;
    info.clean = (await git(dir, ['status', '--porcelain'])) === '';
    info.lastCommitTs = Number(await git(dir, ['log', '-1', '--format=%ct'])) || null;
    try {
      const gitDir = path.resolve(dir, await git(dir, ['rev-parse', '--git-dir']));
      info.gitMtimeMs = (await fsp.stat(path.join(gitDir, 'index'))).mtimeMs;
    } catch {}
    let def = 'origin/main';
    try { def = await git(dir, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']); } catch {}
    try {
      info.unpushed = Number(await git(dir, ['rev-list', '--count', 'HEAD', '--not', '--remotes']));
    } catch {}
    try {
      await git(dir, ['merge-base', '--is-ancestor', 'HEAD', def]);
      // A fresh worktree sitting on the default tip is trivially an ancestor; require it to have moved on.
      const [head, tip] = await Promise.all([git(dir, ['rev-parse', 'HEAD']), git(dir, ['rev-parse', def])]);
      info.branchMerged = head !== tip;
    } catch {}
  } catch {}
  return info;
}

const gitCache = new Map(); // key -> { at, info, pending }
const duCache = new Map(); // key -> { at, bytes, pending }

function cachedAsync(cache, key, ttl, load) {
  const c = cache.get(key) || { at: 0, value: null, pending: false };
  cache.set(key, c);
  if (!c.pending && Date.now() - c.at >= ttl) {
    c.pending = true;
    load()
      .then((v) => { c.value = v; c.at = Date.now(); })
      .catch(() => {})
      .finally(() => { c.pending = false; });
  }
  return c.value;
}

async function listWorktrees(root) {
  const out = [];
  let projects = [];
  try { projects = await fsp.readdir(root, { withFileTypes: true }); } catch { return out; }
  for (const p of projects) {
    if (!p.isDirectory()) continue;
    try {
      for (const w of await fsp.readdir(path.join(root, p.name), { withFileTypes: true })) {
        if (w.isDirectory()) out.push({ project: p.name, name: w.name, dir: path.join(root, p.name, w.name) });
      }
    } catch {}
  }
  return out;
}

// Null means unknown, not an empty inventory: never infer orphanhood on DB failure.
export async function readLiveThreadPaths(dbPath = STATE_DB) {
  let db;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare(`SELECT json_extract(payload_json, '$.worktreePath') AS path
      FROM orchestration_v2_projection_threads
      WHERE archived_at IS NULL AND deleted_at IS NULL`).all();
    return new Set(rows.map((r) => r.path).filter((p) => typeof p === 'string' && path.isAbsolute(p)).map((p) => path.resolve(p)));
  } catch {
    return null;
  } finally {
    if (db) db.close();
  }
}

let cache = { at: 0, data: null, pending: null };

export async function collectWorktrees({ root = WORKTREES_ROOT, maxAgeMs = COLLECT_TTL_MS } = {}) {
  if (cache.data && Date.now() - cache.at < maxAgeMs) return cache.data;
  if (cache.pending) return cache.pending;
  cache.pending = (async () => {
    const [list, usage, liveThreads] = await Promise.all([listWorktrees(root), Promise.resolve(scanProcessesByWorktree(root)), readLiveThreadPaths()]);
    const now = Date.now();
    const rows = list.map((w) => {
      const key = `${w.project}/${w.name}`;
      const u = usage.get(key);
      const g = cachedAsync(gitCache, key, GIT_TTL_MS, () => readGitInfo(w.dir)) || {};
      const sizeBytes = cachedAsync(duCache, key, DU_TTL_MS, () => queueDuBytes(w.dir, { priority: 'low', timeoutMs: 60_000 }));
      let mtime = g.gitMtimeMs || 0;
      try { mtime = Math.max(mtime, fs.statSync(w.dir).mtimeMs); } catch {}
      if (g.lastCommitTs) mtime = Math.max(mtime, g.lastCommitTs * 1000);
      const ageDays = mtime ? (now - mtime) / 86_400_000 : null;
      const active = !!u && u.procs > 0;
      const liveThread = liveThreads === null ? null : liveThreads.has(path.resolve(w.dir));
      const orphan = evaluateOrphan({ active, liveThread, ageDays, ...g });
      return {
        key, project: w.project, name: w.name, branch: g.branch || null,
        cpuPct: Number((u?.cpuPct || 0).toFixed(1)), rssBytes: u?.rssBytes || 0, procs: u?.procs || 0,
        ports: u ? [...u.ports].sort((a, b) => a - b) : [], sizeBytes: sizeBytes ?? null,
        clean: g.clean ?? null, unpushed: g.unpushed ?? null, ageDays: ageDays == null ? null : Number(ageDays.toFixed(1)),
        active, liveThread, ...orphan,
      };
    });
    rows.sort((a, b) => b.cpuPct - a.cpuPct || b.rssBytes - a.rssBytes || (b.sizeBytes || 0) - (a.sizeBytes || 0));
    const projects = new Map();
    for (const r of rows) {
      const p = projects.get(r.project) || { project: r.project, count: 0, cpuPct: 0, rssBytes: 0, sizeBytes: 0, orphans: 0 };
      p.count += 1; p.cpuPct += r.cpuPct; p.rssBytes += r.rssBytes; p.sizeBytes += r.sizeBytes || 0; p.orphans += r.orphan ? 1 : 0;
      projects.set(r.project, p);
    }
    const orphans = rows.filter((r) => r.orphan).sort((a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0));
    const data = {
      staleDays: STALE_DAYS,
      worktrees: rows,
      projects: [...projects.values()].map((p) => ({ ...p, cpuPct: Number(p.cpuPct.toFixed(1)) })).sort((a, b) => b.sizeBytes - a.sizeBytes),
      orphans,
      orphanBytes: orphans.reduce((s, r) => s + (r.sizeBytes || 0), 0),
      updatedAt: now,
    };
    cache = { at: now, data, pending: null };
    return data;
  })().finally(() => { cache.pending = null; });
  return cache.pending;
}
