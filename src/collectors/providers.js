// Discovers AI provider accounts from T3 Code's own settings, so new provider
// instances show up on the dashboard without code changes.
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { expandHome } from '../env.js';

const HOME = os.homedir();
const T3_HOME = expandHome(process.env.T3CODE_HOME) || path.join(HOME, '.t3');
const SETTINGS_FILE = path.join(T3_HOME, 'userdata', 'settings.json');
const AG_BASE = path.join(T3_HOME, 'userdata', 'providers', 'antigravity');

// T3 driver id -> provider name used for colours and process matching.
const DRIVER_PROVIDER = {
  claudeAgent: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
  cursor: 'Cursor',
  opencode: 'OpenCode',
};

// Drivers whose usage limits this monitor knows how to read.
export const TRACKED_KINDS = new Set(['claude', 'codex', 'antigravity', 't3']);

// Uses shared expandHome from ../env.js

function titleCase(s) {
  return s.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

export function toAccount(id, inst) {
  const driver = inst.driver || id;
  const provider = DRIVER_PROVIDER[driver] || titleCase(driver);
  const acc = {
    id,
    driver,
    provider,
    label: inst.displayName || (DRIVER_PROVIDER[driver] && id === driver ? provider : titleCase(id)),
    color: /^#[0-9a-f]{3,8}$/i.test(inst.accentColor || '') ? inst.accentColor : null,
    kind: null,
  };
  const home = expandHome(inst.config?.homePath);
  if (driver === 'claudeAgent') {
    acc.kind = 'claude';
    acc.homeDir = home || path.join(HOME, '.claude');
    acc.credPath = path.join(acc.homeDir, '.credentials.json');
  } else if (driver === 'codex') {
    acc.kind = 'codex';
    acc.homeDir = home || expandHome(process.env.CODEX_HOME) || path.join(HOME, '.codex');
    acc.credPath = path.join(acc.homeDir, 'auth.json');
  } else if (driver === 'antigravity') {
    acc.kind = 'antigravity';
    acc.hash = createHash('sha256').update(id).digest('hex');
    acc.usageHome = path.join(AG_BASE, acc.hash, 'usage-home');
    acc.acpDir = path.join(AG_BASE, acc.hash, 'antigravity-acp');
    acc.binaryPath = expandHome(inst.config?.binaryPath) || null;
  } else {
    acc.kind = 't3'; // usage only via T3 Code's own cache (e.g. Cursor/Grok)
    if (driver === 'cursor') {
      acc.homeDir = home || expandHome(process.env.CURSOR_HOME) || path.join(HOME, '.cursor');
    } else if (driver === 'opencode') {
      const xdgData = expandHome(process.env.XDG_DATA_HOME) || path.join(HOME, '.local', 'share');
      acc.dataDir = home || expandHome(process.env.OPENCODE_DATA_DIR) || path.join(xdgData, 'opencode');
    }
  }
  return acc;
}

let cache = { mtimeMs: -1, accounts: [] };

// All enabled provider instances, in T3's settings order. Re-read on change.
export async function getProviderAccounts({ strict = false } = {}) {
  try {
    const st = await fs.stat(SETTINGS_FILE);
    if (!strict && st.mtimeMs === cache.mtimeMs) return cache.accounts;
    const settings = JSON.parse(await fs.readFile(SETTINGS_FILE, 'utf8'));
    const accounts = Object.entries(settings.providerInstances || {})
      .filter(([, inst]) => inst && inst.enabled !== false)
      .map(([id, inst]) => ({ ...toAccount(id, inst), usageAccess: inst.usageAccess || 'allowed' }));
    cache = { mtimeMs: st.mtimeMs, accounts };
  } catch {
    if (strict) return [];
    // Keep the last good list if settings.json is mid-write or unreadable.
  }
  return cache.accounts;
}
