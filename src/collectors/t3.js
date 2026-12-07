import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getLastProcScan, scanProcesses } from './procScan.js';
import { getProviderAccounts } from './providers.js';
import { getCachedUnit, queryUserUnits } from './systemdUnits.js';

const HOME = os.homedir();
const WORKTREES_ROOT = path.join(HOME, '.t3', 'worktrees');

let worktreeCache = { total: 0, byProject: [], updatedAt: 0 };

async function getWorktreeInventory(maxAgeMs = 10_000) {
  const now = Date.now();
  if (now - worktreeCache.updatedAt < maxAgeMs) {
    return { total: worktreeCache.total, byProject: worktreeCache.byProject };
  }
  try {
    const projects = await fs.readdir(WORKTREES_ROOT, { withFileTypes: true });
    const byProject = [];
    let total = 0;
    for (const p of projects) {
      if (!p.isDirectory()) continue;
      try {
        const entries = await fs.readdir(path.join(WORKTREES_ROOT, p.name), { withFileTypes: true });
        let count = 0;
        for (let i = 0; i < entries.length; i++) {
          if (entries[i].isDirectory()) count += 1;
        }
        if (count > 0) {
          byProject.push({ project: p.name, count });
          total += count;
        }
      } catch {
        // ignore race with concurrent worktree removal
      }
    }
    byProject.sort((a, b) => b.count - a.count);
    worktreeCache = { total, byProject, updatedAt: Date.now() };
    return { total, byProject };
  } catch {
    worktreeCache = { total: 0, byProject: [], updatedAt: Date.now() };
    return { total: 0, byProject: [] };
  }
}

export async function collectT3({ procScan = null, unitMap = null, accounts = null, active = true } = {}) {
  let serviceUnit;
  if (unitMap) {
    serviceUnit = unitMap.get('t3code.service') || getCachedUnit('t3code.service');
  } else {
    const units = await queryUserUnits(['t3code.service'], { maxAgeMs: active ? 4000 : 15_000 });
    serviceUnit = units.get('t3code.service') || getCachedUnit('t3code.service');
  }

  const service = {
    active: serviceUnit.active,
    state: serviceUnit.state,
    subState: serviceUnit.subState,
    mainPid: serviceUnit.mainPid,
    memoryBytes: serviceUnit.memoryBytes,
    tasks: serviceUnit.tasks,
    cpuTimeSec: serviceUnit.cpuTimeSec,
  };

  const resolvedAccounts = accounts || (active ? await getProviderAccounts() : []);
  const scan = procScan || (active ? scanProcesses({ accounts: resolvedAccounts }) : getLastProcScan());
  const worktrees = active
    ? await getWorktreeInventory(10_000)
    : { total: worktreeCache.total, byProject: worktreeCache.byProject };

  return { service, agents: scan.agents, worktrees };
}
