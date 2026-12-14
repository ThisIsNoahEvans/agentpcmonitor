import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { getProviderAccounts, TRACKED_KINDS } from './providers.js';

const execFileAsync = promisify(execFile);
const HOME = os.homedir();
const REFRESH_MS = 5 * 60 * 1000; // 5 minutes (gentle on Anthropic OAuth usage endpoint)
const MANUAL_COOLDOWN_MS = 15_000;

// Accounts come from T3 Code's providerInstances; refreshed each poll.
let ACCOUNTS = [];
async function loadAccounts() {
  ACCOUNTS = (await getProviderAccounts()).filter((a) => a.usageAccess !== 'denied');
  return ACCOUNTS;
}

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
  // Ids before accounts came from T3 settings -> their T3 instance ids.
  const LEGACY_IDS = { 'claude-1': 'claudeAgent', 'claude-2': 'claude_2', 'ag-1': 'antigravity', 'ag-2': 'antigravity_nje' };
  for (const v of Object.values(saved)) {
    if (!v?.id || !v.updatedAt) continue;
    const id = LEGACY_IDS[v.id] || v.id;
    if (!accountState.has(id)) accountState.set(id, { ...v, id, stale: true });
  }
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

// T3 Code already polls provider usage and caches it per provider instance, so
// read that first: it costs no request against the throttled usage endpoint.
const T3_CACHE_DIR = path.join(HOME, '.t3', 'caches');
const T3_CACHE_MAX_AGE_MS = 15 * 60 * 1000;
export function parseT3Usage(d, acc, now = Date.now()) {
  const ul = d?.usageLimits;
  if (!ul?.checkedAt || now - Date.parse(ul.checkedAt) > T3_CACHE_MAX_AGE_MS) return null;
  if (d.auth?.status === 'unauthenticated') return null;
  let wins = ul.windows || [];
  // Antigravity also reports "3p-*" (Claude and GPT) windows of the same kinds; we show Gemini's.
  if (acc.kind === 'antigravity') wins = wins.filter((w) => w.id?.startsWith('gemini-'));
  const win = (kind) => wins.find((w) => w.kind === kind);
  // Generic providers (Cursor etc.) may only expose monthly windows: use the first two.
  const s = win('session') || (acc.kind === 't3' ? wins[0] : null) || {};
  const w = win('weekly') || (acc.kind === 't3' ? wins.find((x) => x !== s) : null) || {};
  const sessionUsedPct = clampPct(s.usedPercent);
  const weeklyUsedPct = clampPct(w.usedPercent);
  if (sessionUsedPct == null && weeklyUsedPct == null) return null;
  return {
    plan: acc.kind === 'antigravity' ? 'Gemini' : d.auth?.type || null,
    limitReached: sessionUsedPct === 100 || weeklyUsedPct === 100,
    sessionUsedPct,
    sessionResetsAt: s.resetsAt || null,
    weeklyUsedPct,
    weeklyResetsAt: w.resetsAt || null,
    ...(acc.kind === 't3' ? { sessionLabel: s.label || null, weeklyLabel: w.label || null } : {}),
    ...(acc.kind === 'claude' ? { extraUsageEnabled: false } : {}),
    ...(ul.resetCredits ? { resetCreditsAvailable: ul.resetCredits.availableCount ?? null } : {}),
  };
}

async function readT3UsageCache(acc) {
  try {
    return parseT3Usage(JSON.parse(await fs.readFile(path.join(T3_CACHE_DIR, `${acc.id}.json`), 'utf8')), acc);
  } catch {
    return null;
  }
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
  let bin = acc.binaryPath || AGY_BIN;
  try {
    await fs.access(bin);
  } catch {
    bin = 'agy';
  }
  let stdout;
  try {
    ({ stdout } = await execFileAsync(bin, ['usage'], {
      timeout: 20_000,
      env: { ...process.env, HOME: acc.usageHome },
    }));
  } catch (err) {
    const out = `${err.stderr || ''}\n${err.stdout || ''}`;
    if (/not eligible|verify your account|sign ?in/i.test(out)) {
      throw new Error('Account needs verifying or signing in again in Antigravity');
    }
    // First error line only; never surface sign-in URLs.
    const line = out.split('\n').map((l) => l.trim()).find((l) => /^Error:/i.test(l));
    throw new Error(line ? line.replace(/https?:\/\/\S+/g, '').slice(0, 160) : 'agy usage failed');
  }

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

function baseFields(acc) {
  return { id: acc.id, provider: acc.provider, label: acc.label, subtitle: null, color: acc.color };
}

function emptyMetrics() {
  return {
    plan: null,
    limitReached: false,
    sessionUsedPct: null,
    sessionResetsAt: null,
    weeklyUsedPct: null,
    weeklyResetsAt: null,
  };
}

async function pollAccount(acc) {
  if (!TRACKED_KINDS.has(acc.kind)) return; // no usage API for this driver

  const prev = accountState.get(acc.id);
  const bo = backoff.get(acc.id);
  const cached = await readT3UsageCache(acc);
  if (!cached && bo && Date.now() < bo.nextAt) return; // still backing off after a 429
  try {
    let metrics;
    if (cached) metrics = cached;
    else if (acc.kind === 't3') throw new Error('No recent usage from T3 Code yet');
    else if (acc.kind === 'claude') metrics = await fetchClaude(acc);
    else if (acc.kind === 'codex') metrics = await fetchCodex(acc);
    else if (acc.kind === 'antigravity') metrics = await fetchAntigravity(acc);

    accountState.set(acc.id, {
      ...baseFields(acc),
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
      note = `${acc.provider} is throttling this token (429) · retry in ${Math.round(wait / 60000)}m`;
    }
    if (prev && prev.updatedAt) {
      // Preserve last-known good values
      accountState.set(acc.id, {
        ...prev,
        ...baseFields(acc),
        stale: true,
        note,
      });
    } else {
      accountState.set(acc.id, {
        ...baseFields(acc),
        ...emptyMetrics(),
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
      await loadAccounts();
      // Run lightweight HTTP providers concurrently; stagger Claude accounts to avoid 429s
      // and serialize `agy usage` subprocesses so 5+ Antigravity accounts don't spike RAM (~180MB each).
      const claudeAccs = ACCOUNTS.filter((a) => a.kind === 'claude');
      const agAccs = ACCOUNTS.filter((a) => a.kind === 'antigravity');
      const otherAccs = ACCOUNTS.filter((a) => a.kind !== 'claude' && a.kind !== 'antigravity');

      const claudeTask = (async () => {
        for (let i = 0; i < claudeAccs.length; i++) {
          if (i > 0) await new Promise((r) => setTimeout(r, 1500));
          await pollAccount(claudeAccs[i]);
        }
      })();

      const agTask = (async () => {
        for (let i = 0; i < agAccs.length; i++) {
          await pollAccount(agAccs[i]);
        }
      })();

      await Promise.all([claudeTask, agTask, ...otherAccs.map((a) => pollAccount(a))]);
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
    if (!TRACKED_KINDS.has(acc.kind)) {
      return { ...baseFields(acc), ...emptyMetrics(), status: 'untracked', stale: false, note: null, updatedAt: null };
    }
    const st = accountState.get(acc.id);
    // Labels and colours follow T3 settings even for cached values.
    if (st) return { ...st, ...baseFields(acc) };
    return { ...baseFields(acc), ...emptyMetrics(), status: 'loading', stale: false, note: null, updatedAt: null };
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
  loadAccounts().catch(() => {}); // cheap: settings.json is only re-read when it changes
  if (!refreshInFlight && (lastRefreshAt === 0 || now - lastRefreshAt >= REFRESH_MS)) {
    refreshProviderLimits(false).catch(() => {});
  }
  return getLimitsSnapshot();
}
