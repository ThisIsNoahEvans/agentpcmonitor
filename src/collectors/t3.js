import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { getProviderAccounts } from './providers.js';

const execFileAsync = promisify(execFile);
const HOME = os.homedir();
const WORKTREES_ROOT = path.join(HOME, '.t3', 'worktrees');

async function getT3ServiceStatus() {
  try {
    const { stdout } = await execFileAsync(
      'systemctl',
      [
        '--user',
        'show',
        't3code.service',
        '--property=ActiveState,SubState,MainPID,MemoryCurrent,TasksCurrent,ActiveEnterTimestampMonotonic,CPUUsageNSec',
      ],
      { timeout: 3000 }
    );
    const props = {};
    for (const line of stdout.split('\n')) {
      const idx = line.indexOf('=');
      if (idx > 0) props[line.slice(0, idx)] = line.slice(idx + 1).trim();
    }
    const memBytes = Number(props.MemoryCurrent);
    const tasks = Number(props.TasksCurrent);
    const cpuSec = Number(props.CPUUsageNSec) / 1e9;
    return {
      active: props.ActiveState === 'active',
      state: props.ActiveState || 'unknown',
      subState: props.SubState || 'unknown',
      mainPid: Number(props.MainPID) || null,
      memoryBytes: Number.isFinite(memBytes) ? memBytes : 0,
      tasks: Number.isFinite(tasks) ? tasks : 0,
      cpuTimeSec: Number.isFinite(cpuSec) ? Math.round(cpuSec) : 0,
    };
  } catch {
    return { active: false, state: 'unknown', subState: 'unknown', mainPid: null, memoryBytes: 0, tasks: 0, cpuTimeSec: 0 };
  }
}

const HOME_DIR = process.env.HOME || os.homedir();

async function readEnv(pid) {
  try {
    return (await fs.readFile(`/proc/${pid}/environ`, 'utf8')).split('\0');
  } catch {
    return [];
  }
}

// Which T3 provider instance an agent process runs under, matching the AI limits cards.
async function resolveAccount(pid, provider, args, accounts) {
  const env = await readEnv(pid);
  const get = (k) => env.find((e) => e.startsWith(`${k}=`))?.slice(k.length + 1);
  const ofKind = (kind) => accounts.filter((a) => a.kind === kind);
  const tilde = (p) => p.replace(HOME_DIR, '~');
  if (provider === 'Claude') {
    const dir = (get('CLAUDE_CONFIG_DIR') || `${HOME_DIR}/.claude`).replace(/\/+$/, '');
    return ofKind('claude').find((a) => a.homeDir === dir)?.label || tilde(dir);
  }
  if (provider === 'Codex') {
    const dir = (get('CODEX_HOME') || `${HOME_DIR}/.codex`).replace(/\/+$/, '');
    return ofKind('codex').find((a) => a.homeDir === dir)?.label || tilde(dir);
  }
  if (provider === 'Antigravity') {
    const hay = env.join(' ') + ' ' + args;
    return ofKind('antigravity').find((a) => hay.includes(a.hash))?.label || 'Antigravity (unknown)';
  }
  const named = accounts.filter((a) => a.provider === provider);
  return named.length === 1 ? named[0].label : null;
}

async function readCwd(pid) {
  try {
    return await fs.readlink(`/proc/${pid}/cwd`);
  } catch {
    return '';
  }
}

async function getActiveAgents() {
  try {
    const { stdout } = await execFileAsync(
      'ps',
      ['-eo', 'pid=,ppid=,pcpu=,rss=,comm=,args='],
      { timeout: 3000, maxBuffer: 4 * 1024 * 1024 }
    );
    const accounts = await getProviderAccounts();
    const agents = [];
    for (const line of stdout.split('\n')) {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(.*)$/);
      if (!m) continue;
      const pid = Number(m[1]);
      // Skip the monitor's own helpers (e.g. `agy usage` from the limits collector).
      if (Number(m[2]) === process.pid) continue;
      const cpuPct = Number(m[3]);
      const rssBytes = Number(m[4]) * 1024;
      const comm = m[5];
      const args = m[6];

      let provider = null;
      if (comm === 'claude' && args.includes('--output-format stream-json')) {
        provider = 'Claude';
      } else if (args.includes('codex') && (args.includes('app-server') || args.includes('exec'))) {
        provider = 'Codex';
      } else if (comm === 'agy' || args.includes('antigravity-acp')) {
        provider = 'Antigravity';
      } else if (args.includes('opencode') && args.includes('t3')) {
        provider = 'OpenCode';
      }
      if (!provider) continue;

      const modelMatch = args.match(/--model[= ](\S+)/);
      const wtMatch = args.match(/\/\.t3\/worktrees\/([^/\s]+)\/([^/\s"]+)/);
      const projMatch = args.match(/\/\.t3\/projects\/([^/\s"]+)/);

      const cwd = await readCwd(pid);
      const cwdWt = cwd.match(/\/\.t3\/worktrees\/([^/]+)\/([^/]+)/);
      const cwdProj = cwd.match(/\/\.t3\/projects\/([^/]+)/);
      let workspace = 'default';
      if (cwdWt) workspace = `${cwdWt[1]} / ${cwdWt[2].slice(0, 32)}`;
      else if (cwdProj) workspace = cwdProj[1];
      else if (wtMatch) workspace = `${wtMatch[1]} / ${wtMatch[2].slice(0, 32)}`;
      else if (projMatch) workspace = projMatch[1];

      const account = await resolveAccount(pid, provider, args, accounts);
      agents.push({
        pid,
        provider,
        account,
        color: accounts.find((a) => a.label === account)?.color || null,
        model: modelMatch ? modelMatch[1] : null,
        workspace,
        cpuPct,
        rssBytes,
      });
    }
    return agents.sort((a, b) => b.rssBytes - a.rssBytes);
  } catch {
    return [];
  }
}

async function getWorktreeInventory() {
  try {
    const projects = await fs.readdir(WORKTREES_ROOT, { withFileTypes: true });
    const byProject = [];
    let total = 0;
    for (const p of projects) {
      if (!p.isDirectory()) continue;
      try {
        const entries = await fs.readdir(path.join(WORKTREES_ROOT, p.name), { withFileTypes: true });
        const count = entries.filter((e) => e.isDirectory()).length;
        if (count > 0) {
          byProject.push({ project: p.name, count });
          total += count;
        }
      } catch {
        // ignore race with concurrent worktree removal
      }
    }
    byProject.sort((a, b) => b.count - a.count);
    return { total, byProject };
  } catch {
    return { total: 0, byProject: [] };
  }
}

export async function collectT3() {
  const [service, agents, worktrees] = await Promise.all([
    getT3ServiceStatus(),
    getActiveAgents(),
    getWorktreeInventory(),
  ]);
  return { service, agents, worktrees };
}
