import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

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

const HOME_DIR = process.env.HOME || '/home/noah';
// Antigravity account dirs under ~/.t3/userdata/providers/antigravity/<hash>
const AG_ACCOUNTS = [
  ['ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32', 'Antigravity 1 · NJM'],
  ['6366cc49152c60b904e080a47f687ba41590d5bbafc2bb7ed681889cb5a10318', 'Antigravity 2 · NJE'],
];

async function readEnv(pid) {
  try {
    return (await fs.readFile(`/proc/${pid}/environ`, 'utf8')).split('\0');
  } catch {
    return [];
  }
}

// Which login/account an agent process runs under, matching the AI limits cards.
async function resolveAccount(pid, provider, args) {
  const env = await readEnv(pid);
  const get = (k) => env.find((e) => e.startsWith(`${k}=`))?.slice(k.length + 1);
  if (provider === 'Claude') {
    const dir = (get('CLAUDE_CONFIG_DIR') || `${HOME_DIR}/.claude`).replace(/\/+$/, '');
    if (dir === `${HOME_DIR}/.claude`) return 'Claude 1';
    if (dir === `${HOME_DIR}/.claude2`) return 'Claude 2';
    return dir.replace(HOME_DIR, '~');
  }
  if (provider === 'Codex') return get('CODEX_HOME') ? get('CODEX_HOME').replace(HOME_DIR, '~') : 'Codex';
  if (provider === 'Antigravity') {
    const hay = env.join(' ') + ' ' + args;
    const hit = AG_ACCOUNTS.find(([hash]) => hay.includes(hash));
    return hit ? hit[1] : 'Antigravity (unknown)';
  }
  return null;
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

      agents.push({
        pid,
        provider,
        account: await resolveAccount(pid, provider, args),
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
