import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const HOME = os.homedir();
const AG_BASE = path.join(HOME, '.t3', 'userdata', 'providers', 'antigravity');

const REFRESH_MS = 5 * 60 * 1000; // 5 minutes (gentle on Anthropic OAuth usage endpoint)
const MANUAL_COOLDOWN_MS = 15_000;

const ACCOUNTS = [
  {
    id: 'claude-1',
    provider: 'Claude',
    label: 'Claude 1',
    kind: 'claude',
    credPath: path.join(HOME, '.claude', '.credentials.json'),
  },
  {
    id: 'claude-2',
    provider: 'Claude',
    label: 'Claude 2',
    kind: 'claude',
    credPath: path.join(HOME, '.claude2', '.credentials.json'),
  },
  {
    id: 'codex',
    provider: 'Codex',
    label: 'Codex',
    kind: 'codex',
    credPath: path.join(HOME, '.codex', 'auth.json'),
  },
  {
    id: 'ag-1',
    provider: 'Antigravity',
    label: 'Antigravity 1',
    subtitle: 'NJM',
    kind: 'antigravity',
    usageHome: path.join(AG_BASE, 'ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32', 'usage-home'),
  },
  {
    id: 'ag-2',
    provider: 'Antigravity',
    label: 'Antigravity 2',
    subtitle: 'NJE',
    kind: 'antigravity',
    usageHome: path.join(AG_BASE, '6366cc49152c60b904e080a47f687ba41590d5bbafc2bb7ed681889cb5a10318', 'usage-home'),
  },
];

// Keep last-known good data per account so transient 429s never wipe the UI
const accountState = new Map();
let lastRefreshAt = 0;
let refreshInFlight = null;

// Per-account 429 backoff: 5m, 10m, 20m … capped at 60m, so we stop adding to
// the request pressure on a token that is already being throttled.
const backoff = new Map(); // id -> { failures, nextAt }
const BACKOFF_BASE_MS = 5 * 60 * 1000;
const BACKOFF_MAX_MS = 60 * 60 * 1000;

// Persist last-known good values so a service restart doesn't blank the cards.
const STATE_FILE = path.join(HOME, '.cache', 'agentpcmonitor', 'limits-state.json');
try {
  const saved = JSON.parse(await fs.readFile(STATE_FILE, 'utf8'));
  for (const v of Object.values(saved)) if (v?.id && v.updatedAt) accountState.set(v.id, { ...v, stale: true });
} catch {}
async function saveState() {
  const good = {};
  for (const [id, v] of accountState) if (v.updatedAt) good[id] = v;
  try {
    await fs.mkdir(path.dirname(STATE_FILE), { recursive: true });
    await fs.writeFile(STATE_FILE, JSON.stringify(good));
  } catch {}
}

function toIso(ts) {
  if (ts == null) return null;
  if (typeof ts === 'string') return ts;
  const n = Number(ts);
  if (!Number.isFinite(n)) return null;
  return new Date(n * 1000).toISOString();
}

function clampPct(v) {
  if (v == null || !Number.isFinite(Number(v))) return null;
  return Math.max(0, Math.min(100, Math.round(Number(v))));
}

async function fetchClaude(acc) {
  const raw = await fs.readFile(acc.credPath, 'utf8');
  const cred = JSON.parse(raw)?.claudeAiOauth;
  if (!cred?.accessToken) throw new Error('missing credentials');

  const res = await fetch('https://api.anthropic.com/api/oauth/usage', {
    headers: {
      Authorization: `Bearer ${cred.accessToken}`,
      'anthropic-beta': 'oauth-2025-04-20',
      'anthropic-version': '2023-06-01',
      'User-Agent': 'claude-code',
    },
    signal: AbortSignal.timeout(15_000),
  });

  if (res.status === 429) {
    const err = new Error('Usage API rate-limited (429)');
    err.rateLimited = true;
    throw err;
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const data = await res.json();
  const fiveHour = data.five_hour || {};
  const sevenDay = data.seven_day || {};
  const sessionUsedPct = clampPct(fiveHour.utilization);
  const weeklyUsedPct = clampPct(sevenDay.utilization);

  return {
    plan: cred.subscriptionType || null,
    limitReached: sessionUsedPct === 100 || weeklyUsedPct === 100,
    sessionUsedPct,
    sessionResetsAt: toIso(fiveHour.resets_at),
    weeklyUsedPct,
    weeklyResetsAt: toIso(sevenDay.resets_at),
    extraUsageEnabled: Boolean(data.extra_usage?.is_enabled),
  };
}

async function fetchCodex(acc) {
  const raw = await fs.readFile(acc.credPath, 'utf8');
  const toks = JSON.parse(raw)?.tokens;
  if (!toks?.access_token) throw new Error('missing credentials');

  const res = await fetch('https://chatgpt.com/backend-api/wham/usage', {
    headers: {
      Authorization: `Bearer ${toks.access_token}`,
      'ChatGPT-Account-Id': toks.account_id || '',
      'User-Agent': 'codex-cli',
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(15_000),
  });

  if (res.status === 429) {
    const err = new Error('Usage API rate-limited (429)');
    err.rateLimited = true;
    throw err;
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const data = await res.json();
  const rl = data.rate_limit || {};
  const primary = rl.primary_window || {};
  const weekly = rl.secondary_window || {};
  const sessionUsedPct = clampPct(primary.used_percent);
  const weeklyUsedPct = clampPct(weekly.used_percent);

  return {
    plan: data.plan_type || null,
    limitReached: Boolean(rl.limit_reached) || rl.allowed === false,
    sessionUsedPct,
    sessionResetsAt: toIso(primary.reset_at),
    weeklyUsedPct,
    weeklyResetsAt: toIso(weekly.reset_at),
    resetCreditsAvailable: data.rate_limit_reset_credits?.available_count ?? null,
  };
}

const AGY_BIN = path.join(HOME, '.local', 'bin', 'agy');

async function fetchAntigravity(acc) {
  let bin = AGY_BIN;
  try {
    await fs.access(AGY_BIN);
  } catch {
    bin = 'agy';
  }
  const { stdout } = await execFileAsync(bin, ['usage'], {
    timeout: 20_000,
    env: { ...process.env, HOME: acc.usageHome },
  });

  let sessionUsedPct = null;
  let sessionResetsAt = null;
  let weeklyUsedPct = null;
  let weeklyResetsAt = null;

  for (const line of stdout.split('\n')) {
    if (!line.startsWith('Gemini')) continue;
    const parts = line.split('\t').map((s) => s.trim());
    if (parts.length < 3) continue;
    const label = parts[1].toLowerCase();
    const pctMatch = parts[2].match(/(\d+(?:\.\d+)?)\s*%/);
    if (!pctMatch) continue;
    const remaining = Number(pctMatch[1]);
    const used = clampPct(100 - remaining);
    const resetAt = parts[3] || null;

    if (label.includes('five hour') || label.includes('5 hour')) {
      sessionUsedPct = used;
      sessionResetsAt = resetAt;
    } else if (label.includes('weekly')) {
      weeklyUsedPct = used;
      weeklyResetsAt = resetAt;
    }
  }

  return {
    plan: 'Gemini',
    limitReached: sessionUsedPct === 100 || weeklyUsedPct === 100,
    sessionUsedPct,
    sessionResetsAt,
    weeklyUsedPct,
    weeklyResetsAt,
  };
}

async function pollAccount(acc) {
  const prev = accountState.get(acc.id);
  const bo = backoff.get(acc.id);
  if (bo && Date.now() < bo.nextAt) return; // still backing off after a 429
  try {
    let metrics;
    if (acc.kind === 'claude') metrics = await fetchClaude(acc);
    else if (acc.kind === 'codex') metrics = await fetchCodex(acc);
    else if (acc.kind === 'antigravity') metrics = await fetchAntigravity(acc);

    accountState.set(acc.id, {
      id: acc.id,
      provider: acc.provider,
      label: acc.label,
      subtitle: acc.subtitle || null,
      ...metrics,
      status: metrics.limitReached ? 'limited' : 'ok',
      stale: false,
      note: null,
      updatedAt: Date.now(),
    });
    backoff.delete(acc.id);
  } catch (err) {
    let note = err.message;
    if (err.rateLimited) {
      const failures = (bo?.failures || 0) + 1;
      const wait = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (failures - 1));
      backoff.set(acc.id, { failures, nextAt: Date.now() + wait });
      note = `Anthropic is throttling this token (429) · retry in ${Math.round(wait / 60000)}m`;
    }
    if (prev && prev.updatedAt) {
      // Preserve last-known good values
      accountState.set(acc.id, {
        ...prev,
        stale: true,
        note,
      });
    } else {
      accountState.set(acc.id, {
        id: acc.id,
        provider: acc.provider,
        label: acc.label,
        subtitle: acc.subtitle || null,
        plan: null,
        limitReached: false,
        sessionUsedPct: null,
        sessionResetsAt: null,
        weeklyUsedPct: null,
        weeklyResetsAt: null,
        status: err.rateLimited ? 'rate-limited' : 'error',
        stale: true,
        note,
        updatedAt: null,
      });
    }
  }
}

export async function refreshProviderLimits(force = false) {
  const now = Date.now();
  if (refreshInFlight) return refreshInFlight;
  if (!force && now - lastRefreshAt < REFRESH_MS) return getLimitsSnapshot();
  if (force && now - lastRefreshAt < MANUAL_COOLDOWN_MS) return getLimitsSnapshot();

  refreshInFlight = (async () => {
    try {
      // Run codex + antigravity in parallel, stagger claude-1 and claude-2 to avoid burst 429s
      const claudeAccs = ACCOUNTS.filter((a) => a.kind === 'claude');
      const otherAccs = ACCOUNTS.filter((a) => a.kind !== 'claude');

      const claudeTask = (async () => {
        for (let i = 0; i < claudeAccs.length; i++) {
          if (i > 0) await new Promise((r) => setTimeout(r, 1500));
          await pollAccount(claudeAccs[i]);
        }
      })();

      await Promise.all([claudeTask, ...otherAccs.map((a) => pollAccount(a))]);
      await saveState();
      lastRefreshAt = Date.now();
    } finally {
      refreshInFlight = null;
    }
    return getLimitsSnapshot();
  })();

  return refreshInFlight;
}

function getLimitsSnapshot() {
  const accounts = ACCOUNTS.map((acc) => {
    return (
      accountState.get(acc.id) || {
        id: acc.id,
        provider: acc.provider,
        label: acc.label,
        subtitle: acc.subtitle || null,
        plan: null,
        limitReached: false,
        sessionUsedPct: null,
        sessionResetsAt: null,
        weeklyUsedPct: null,
        weeklyResetsAt: null,
        status: 'loading',
        stale: false,
        note: null,
        updatedAt: null,
      }
    );
  });

  const limitedCount = accounts.filter((a) => a.limitReached).length;
  return {
    accounts,
    limitedCount,
    updatedAt: lastRefreshAt || null,
    refreshing: Boolean(refreshInFlight),
  };
}

export function collectProviderLimits() {
  const now = Date.now();
  if (!refreshInFlight && (lastRefreshAt === 0 || now - lastRefreshAt >= REFRESH_MS)) {
    refreshProviderLimits(false).catch(() => {});
  }
  return getLimitsSnapshot();
}
