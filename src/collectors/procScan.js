// Unified native /proc process scanner replacing 3 separate `ps` spawns per tick.
// Computes instantaneous delta CPU% from /proc/<pid>/stat, caches immutable per-PID
// metadata (cmdline, uid/user, agent account) by (pid, starttime), and returns
// top processes, active T3 Code agents, and GitHub Runner.Worker processes in one pass.
import fs from 'node:fs';
import os from 'node:os';

import { treeStats } from './agentHealth.js';

const PAGE_SIZE = 4096;
const CLK_TCK = 100;
const HOME_DIR = process.env.HOME || os.homedir();

// Candidate comm names that might be a T3 agent or GitHub Actions worker
const AGENT_OR_WORKER_COMMS = new Set([
  'claude',
  'codex',
  'agy',
  'opencode',
  'node',
  'MainThread',
  'node-MainThread',
  'Runner.Worker',
  'dotnet',
]);

// Cache UID -> username from /etc/passwd once
const uidToUser = new Map();
try {
  const passwd = fs.readFileSync('/etc/passwd', 'utf8');
  for (const line of passwd.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(':');
    if (parts.length >= 3) uidToUser.set(Number(parts[2]), parts[0]);
  }
} catch {}

// Per-process cache keyed by `${pid}:${startTime}`
// Stores immutable metadata: { cmdline, user, account, accountResolved, provider, isWorker }
// Plus mutable timing: { cpuTicks, lastTs, cwd, cwdTs }
const procCache = new Map();
let lastScan = {
  totalCount: 0,
  topCpu: [],
  topMem: [],
  agents: [],
  workers: [],
  scannedAt: 0,
};

function readCmdline(pid) {
  try {
    const buf = fs.readFileSync(`/proc/${pid}/cmdline`);
    if (!buf.length) return '';
    // Replace NUL separators with spaces and trim trailing space
    let out = '';
    for (let i = 0; i < buf.length; i++) {
      out += buf[i] === 0 ? ' ' : String.fromCharCode(buf[i]);
    }
    return out.trim();
  } catch {
    return '';
  }
}

function readUser(pid) {
  try {
    const uid = fs.statSync(`/proc/${pid}`).uid;
    return uidToUser.get(uid) || String(uid);
  } catch {
    return '';
  }
}

function readCwd(pid) {
  try {
    return fs.readlinkSync(`/proc/${pid}/cwd`);
  } catch {
    return '';
  }
}

function readEnv(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
  } catch {
    return [];
  }
}

function resolveAccount(pid, provider, args, accounts = []) {
  const env = readEnv(pid);
  const get = (k) => env.find((e) => e.startsWith(`${k}=`))?.slice(k.length + 1);
  const ofKind = (kind) => accounts.filter((a) => a.kind === kind);
  const tilde = (p) => p.replace(HOME_DIR, '~');
  if (provider === 'Claude') {
    const dir = (get('CLAUDE_CONFIG_DIR') || `${HOME_DIR}/.claude`).replace(/\/+$/, '');
    const hit = ofKind('claude').find((a) => a.homeDir === dir);
    return { account: hit?.label || tilde(dir), color: hit?.color || null };
  }
  if (provider === 'Codex') {
    const dir = (get('CODEX_HOME') || `${HOME_DIR}/.codex`).replace(/\/+$/, '');
    const hit = ofKind('codex').find((a) => a.homeDir === dir);
    return { account: hit?.label || tilde(dir), color: hit?.color || null };
  }
  if (provider === 'Antigravity') {
    const hay = `${env.join(' ')} ${args}`;
    const hit = ofKind('antigravity').find((a) => a.hash && hay.includes(a.hash));
    return { account: hit?.label || 'Antigravity (unknown)', color: hit?.color || null };
  }
  const named = accounts.filter((a) => a.provider === provider);
  if (named.length === 1) return { account: named[0].label, color: named[0].color || null };
  return { account: null, color: null };
}

function classifyProvider(comm, args) {
  if (comm === 'claude' && args.includes('--output-format stream-json')) return 'Claude';
  if (args.includes('codex') && (args.includes('app-server') || args.includes('exec'))) return 'Codex';
  if (comm === 'agy' || args.includes('antigravity-acp')) return 'Antigravity';
  if (args.includes('opencode') && args.includes('t3')) return 'OpenCode';
  return null;
}

function isCandidateComm(comm) {
  if (AGENT_OR_WORKER_COMMS.has(comm)) return true;
  if (comm.includes('antigravity') || comm.includes('codex') || comm.includes('opencode') || comm.includes('Runner')) {
    return true;
  }
  return false;
}

export function parseProcStat(content) {
  const lp = content.indexOf('(');
  const rp = content.lastIndexOf(')');
  if (lp === -1 || rp === -1 || rp <= lp) return null;
  const pid = Number(content.slice(0, lp).trim());
  const comm = content.slice(lp + 1, rp);
  // Fields after ") ": index 0 is state (field 3 in proc(5))
  // ppid=field 4 -> idx 1
  // utime=field 14 -> idx 11
  // stime=field 15 -> idx 12
  // starttime=field 22 -> idx 19
  // rss=field 24 -> idx 21
  const rest = content.slice(rp + 2).split(' ');
  if (rest.length < 22) return null;
  const ppid = Number(rest[1]);
  const utime = Number(rest[11]) || 0;
  const stime = Number(rest[12]) || 0;
  const startTime = rest[19];
  const rssPages = Number(rest[21]) || 0;
  return { pid, ppid, comm, cpuTicks: utime + stime, startTime, rssBytes: rssPages * PAGE_SIZE };
}

export function scanProcesses({ limit = 15, totalMemBytes = os.totalmem(), accounts = [] } = {}) {
  const now = Date.now();
  const uptimeTicks = os.uptime() * CLK_TCK;
  let entries;
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return lastScan;
  }

  const seenKeys = new Set();
  const rows = [];
  const agents = [];
  const workers = [];
  const selfPid = process.pid;

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const c0 = e.charCodeAt(0);
    if (c0 < 48 || c0 > 57) continue;

    let raw;
    try {
      raw = fs.readFileSync(`/proc/${e}/stat`, 'utf8');
    } catch {
      continue;
    }

    const p = parseProcStat(raw);
    if (!p) continue;

    const key = `${p.pid}:${p.startTime}`;
    seenKeys.add(key);

    let cached = procCache.get(key);
    let cpuPct = 0;
    if (cached) {
      const dtSec = (now - cached.lastTs) / 1000;
      if (dtSec > 0.05) {
        const dTicks = Math.max(0, p.cpuTicks - cached.cpuTicks);
        cpuPct = (dTicks / (dtSec * CLK_TCK)) * 100;
      }
      cached.cpuTicks = p.cpuTicks;
      cached.lastTs = now;
    } else {
      const procAgeTicks = Math.max(1, uptimeTicks - Number(p.startTime));
      cpuPct = (p.cpuTicks / procAgeTicks) * 100;
      cached = {
        cpuTicks: p.cpuTicks,
        lastTs: now,
        cmdline: null,
        user: null,
        checkedSpecial: false,
        provider: null,
        account: null,
        color: null,
        accountsKey: '',
        model: null,
        isWorker: false,
        cwd: '',
        cwdTs: 0,
      };
      procCache.set(key, cached);
    }

    const isSelfOrChild = p.pid === selfPid || p.ppid === selfPid;

    // Classify agents and Runner.Worker only once per PID lifetime
    if (!cached.checkedSpecial && !isSelfOrChild) {
      if (isCandidateComm(p.comm)) {
        cached.cmdline = readCmdline(p.pid);
        cached.provider = classifyProvider(p.comm, cached.cmdline);
        cached.isWorker = p.comm === 'Runner.Worker' || cached.cmdline.includes('Runner.Worker');
        if (cached.provider) {
          const modelMatch = cached.cmdline.match(/--model[= ](\S+)/);
          cached.model = modelMatch ? modelMatch[1] : null;
        }
      }
      cached.checkedSpecial = true;
    }

    if (cached.provider && !isSelfOrChild) {
      const accountsKey = accounts.map((a) => `${a.id}:${a.label}:${a.color || ''}`).join('|');
      if (cached.accountsKey !== accountsKey || cached.account === null) {
        const resolved = resolveAccount(p.pid, cached.provider, cached.cmdline || '', accounts);
        cached.account = resolved.account;
        cached.color = resolved.color;
        cached.accountsKey = accountsKey;
      }
      // Refresh cwd at most every 10s for active agents
      if (now - cached.cwdTs >= 10_000) {
        cached.cwd = readCwd(p.pid);
        cached.cwdTs = now;
      }
      const args = cached.cmdline || '';
      const cwdWt = cached.cwd.match(/\/\.t3\/worktrees\/([^/]+)\/([^/]+)/);
      const cwdProj = cached.cwd.match(/\/\.t3\/projects\/([^/]+)/);
      const wtMatch = !cwdWt && !cwdProj ? args.match(/\/\.t3\/worktrees\/([^/\s]+)\/([^/\s"]+)/) : null;
      const projMatch = !cwdWt && !cwdProj && !wtMatch ? args.match(/\/\.t3\/projects\/([^/\s"]+)/) : null;

      let workspace = 'default';
      if (cwdWt) workspace = `${cwdWt[1]} / ${cwdWt[2].slice(0, 32)}`;
      else if (cwdProj) workspace = cwdProj[1];
      else if (wtMatch) workspace = `${wtMatch[1]} / ${wtMatch[2].slice(0, 32)}`;
      else if (projMatch) workspace = projMatch[1];

      agents.push({
        pid: p.pid,
        provider: cached.provider,
        account: cached.account,
        color: cached.color,
        model: cached.model,
        workspace,
        cpuPct: Number(cpuPct.toFixed(1)),
        rssBytes: p.rssBytes,
      });
    }

    if (cached.isWorker && !isSelfOrChild) {
      if (!cached.cwdTs || now - cached.cwdTs >= 10_000) {
        cached.cwd = readCwd(p.pid);
        cached.cwdTs = now;
      }
      workers.push({
        pid: p.pid,
        cpuPct: Number(cpuPct.toFixed(1)),
        rssBytes: p.rssBytes,
        args: cached.cmdline || '',
        cwd: cached.cwd,
      });
    }

    if (!isSelfOrChild) {
      rows.push({
        pid: p.pid,
        ppid: p.ppid,
        comm: p.comm,
        cpuPct,
        rssBytes: p.rssBytes,
        cached,
      });
    }
  }

  // Evict exited PIDs so cache stays bounded
  for (const key of procCache.keys()) {
    if (!seenKeys.has(key)) procCache.delete(key);
  }

  // Pick top-N by CPU (tie-breaking on RSS so idle ticks show resident procs) and by RSS
  const topCpuRaw = [...rows]
    .sort((a, b) => (b.cpuPct !== a.cpuPct ? b.cpuPct - a.cpuPct : b.rssBytes - a.rssBytes))
    .slice(0, limit);
  const topMemRaw = [...rows].sort((a, b) => b.rssBytes - a.rssBytes).slice(0, limit);

  const memDiv = totalMemBytes > 0 ? totalMemBytes : 1;
  const hydrate = (r) => {
    if (r.cached.cmdline === null) r.cached.cmdline = readCmdline(r.pid);
    if (r.cached.user === null) r.cached.user = readUser(r.pid);
    return {
      pid: r.pid,
      user: r.cached.user,
      cpuPct: Number(r.cpuPct.toFixed(1)),
      memPct: Number(((r.rssBytes / memDiv) * 100).toFixed(1)),
      rssBytes: r.rssBytes,
      comm: r.comm,
      cmd: (r.cached.cmdline || r.comm).slice(0, 140),
    };
  };

  for (const a of agents) a.tree = treeStats(a.pid, rows);
  agents.sort((a, b) => b.rssBytes - a.rssBytes);

  lastScan = {
    totalCount: rows.length,
    topCpu: topCpuRaw.map(hydrate),
    topMem: topMemRaw.map(hydrate),
    agents,
    workers,
    scannedAt: now,
  };
  return lastScan;
}

export function getLastProcScan() {
  return lastScan;
}
