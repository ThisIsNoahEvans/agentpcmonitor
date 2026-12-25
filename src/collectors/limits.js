import { claudeCredits, resetOptions } from './resets.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expandHome } from '../env.js';
import { getProviderAccounts, TRACKED_KINDS } from './providers.js';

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
export const T3_HOME = expandHome(process.env.T3CODE_HOME) || path.join(HOME, '.t3');
const T3_CACHE_DIR = path.join(T3_HOME, 'caches');
const T3_CACHE_MAX_AGE_MS = 15 * 60 * 1000;
// T3's Claude driver checks the current snapshot for the exact grant ID
// before contacting Claude. A last-known balance alone cannot be spent.
export function t3Options(acc, raw, now = Date.now()) {
  return resetOptions(acc, raw.usageLimits, now).map(option => {
    const redeemable = acc.kind !== 'claude' || Boolean(raw.version &&
      raw.usageLimits.resetCredits?.options?.some(o => o.creditId === option.creditId));
    return { ...option, reset: { ...option.reset, redeemable } };
  });
}

export function parseT3Usage(d, acc, now = Date.now()) {
  if (!d || d.auth?.status === 'unauthenticated') return null;
  const ul = d.usageLimits;
  const checkedAt = Date.parse(ul?.checkedAt);
  if (!Number.isFinite(checkedAt) || now - checkedAt > T3_CACHE_MAX_AGE_MS) return null;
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
    ...(ul.resetCredits ? { resetCreditsAvailable: ul.resetCredits.availableCount ?? null,
      resets: t3Options(acc, d, now).map(o => o.reset), } : {}),
  };
}

async function readT3CacheRaw(acc, cacheDir = T3_CACHE_DIR) {
  try {
    return JSON.parse(await fs.readFile(path.join(cacheDir, `${acc.id}.json`), 'utf8'));
  } catch {
    return null;
  }
}

export function resolveT3CacheAccount(d, acc, now = Date.now()) {
  if (d?.auth?.status === 'unauthenticated') {
    const provider = acc.provider || (acc.kind === 'antigravity' ? 'Antigravity' : 'T3 Code');
    const err = new Error(`Account needs signing in again in ${provider}`);
    err.authError = true;
    throw err;
  }
  const metrics = parseT3Usage(d, acc, now);
  if (metrics) return metrics;
  throw new Error('No recent usage from T3 Code yet');
}

async function fetchClaude(acc, version) {
  const raw = await fs.readFile(acc.credPath, 'utf8');
  const cred = JSON.parse(raw)?.claudeAiOauth;
  if (!cred?.accessToken) throw new Error('missing credentials');

  const res = await fetch('https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1', {
    headers: {
      Authorization: `Bearer ${cred.accessToken}`,
      'anthropic-beta': 'oauth-2025-04-20',
      'anthropic-version': '2023-06-01',
      'User-Agent': version ? `claude-cli/${version} (external, cli)` : 'claude-code',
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
    resetCredits: claudeCredits(data.cedar_ember),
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

// A successful T3 usage refresh can lose the optional grant section when
// Claude throttles the separate reset check. Keep exact IDs in memory only.
const lastGrants = new Map();
function grantIdentity(acc, raw) {
  return JSON.stringify([acc.homeDir, raw?.auth?.workspaceId, raw?.auth?.email, raw?.auth?.label]);
}

function rememberGrants(acc, raw, credits, now, grants) {
  if (raw?.auth?.status === 'unauthenticated') {
    grants.delete(acc.id);
    return [];
  }
  const identity = grantIdentity(acc, raw);
  if (credits?.availableCount != null) {
    grants.set(acc.id, { identity, credits, at: now });
  }
  const saved = grants.get(acc.id);
  if (!saved || saved.identity !== identity || now - saved.at > 3600_000) {
    grants.delete(acc.id);
    return [];
  }
  return resetOptions(acc, { resetCredits: saved.credits }, now);
}

export async function pollAccount(acc, {
  state = accountState,
  grants = lastGrants,
  readClaude = fetchClaude,
  cacheOnly = false,
  backoffMap = backoff,
  cacheDir = T3_CACHE_DIR,
  now = () => Date.now(),
} = {}) {
  if (!TRACKED_KINDS.has(acc.kind)) return; // no usage API for this driver

  const ts = now();
  const prev = state.get(acc.id);
  const bo = backoffMap.get(acc.id);
  const rawCache = await readT3CacheRaw(acc, cacheDir);
  const cached = parseT3Usage(rawCache, acc, ts);
  if (cacheOnly && rawCache?.auth?.status !== 'unauthenticated' &&
      (!cached || rawCache.usageLimits.resetCredits?.availableCount == null)) {
    if (prev?.resets?.some(r => r.redeemable)) {
      state.set(acc.id, { ...prev, resetUnverified: true, resetCreditsAvailable: null,
        resets: prev.resets.map(r => ({ ...r, redeemable: false })),
        note: 'Last known resets. Waiting for T3 to confirm availability.' });
    }
    return;
  }
  if (!cached && bo && ts < bo.nextAt && rawCache?.auth?.status !== 'unauthenticated') return; // still backing off after a 429
  try {
    let metrics;
    if (acc.kind === 'claude') {
      if (rawCache?.auth?.status === 'unauthenticated') {
        grants.delete(acc.id);
        resolveT3CacheAccount(rawCache, acc, ts);
      }
      let credits = cached && rawCache.usageLimits.resetCredits;
      if (credits?.availableCount == null && !(bo && ts < bo.nextAt)) {
        const { resetCredits, ...usage } = await readClaude(acc, rawCache?.version);
        credits = resetCredits;
        metrics = cached || usage;
      } else metrics = cached;
      const options = rememberGrants(acc, rawCache, credits, ts, grants);
      metrics.resets = cached?.resets ?? options.map(o => ({ ...o.reset, redeemable: false }));
      metrics.resetCreditsAvailable = credits?.availableCount ?? null;
      if (credits?.availableCount == null) {
        metrics.resetUnverified = true;
        metrics.note = options.length ? 'Last known resets. Claude has not confirmed availability.' : 'Claude reset availability unknown.';
      }
    } else if (cached) metrics = cached;
    else if (acc.kind === 't3' || acc.kind === 'antigravity') metrics = resolveT3CacheAccount(rawCache, acc, ts);
    else if (acc.kind === 'codex') metrics = await fetchCodex(acc);

    state.set(acc.id, {
      ...baseFields(acc),
      ...metrics,
      status: metrics.limitReached ? 'limited' : 'ok',
      stale: false,
      note: metrics.note ?? null,
      updatedAt: ts,
    });
    if (!bo || ts >= bo.nextAt) backoffMap.delete(acc.id);
  } catch (err) {
    let note = err.message;
    if (err.rateLimited) {
      const failures = (bo?.failures || 0) + 1;
      const wait = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (failures - 1));
      backoffMap.set(acc.id, { failures, nextAt: ts + wait });
      note = `${acc.provider} is throttling this token (429) · retry in ${Math.round(wait / 60000)}m`;
    }
    if (cached && acc.kind === 'claude') {
      if (/HTTP 40[13]|missing credentials/.test(note)) grants.delete(acc.id);
      const resets = rememberGrants(acc, rawCache, null, ts, grants).map(o => ({ ...o.reset, redeemable: false }));
      state.set(acc.id, { ...baseFields(acc), ...cached, resets, resetUnverified: true,
        resetCreditsAvailable: null, updatedAt: ts, stale: false, status: cached.limitReached ? 'limited' : 'ok',
        note: (resets.length ? 'Last known resets. ' : 'Reset availability unknown. ') +
          (err.rateLimited ? note : 'Claude reset check failed.') });
    } else if (!err.authError && prev && prev.updatedAt) {
      // Preserve last-known good values
      state.set(acc.id, {
        ...prev,
        ...baseFields(acc),
        stale: true,
        note,
      });
    } else {
      state.set(acc.id, {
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
      // Run lightweight providers concurrently; stagger Claude accounts to avoid 429s.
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

// T3 may write grants and overwrite them with a windows-only reading
// between two network polls. Sample its local files without another API call.
let lastGrantScan = 0;
export function collectProviderLimits() {
  const now = Date.now();
  loadAccounts().catch(() => {}); // cheap: settings.json is only re-read when it changes
  if (!refreshInFlight && (lastRefreshAt === 0 || now - lastRefreshAt >= REFRESH_MS)) {
    refreshProviderLimits(false).catch(() => {});
  } else if (!refreshInFlight && now - lastGrantScan >= 15_000) {
    lastGrantScan = now;
    for (const acc of ACCOUNTS) {
      if (acc.kind === 'claude') pollAccount(acc, { cacheOnly: true }).catch(() => {});
    }
  }
  return getLimitsSnapshot();
}

// Resolve only a currently enabled host instance against the latest T3 cache.
export async function resolveReset(accountId, ref) {
  const acc = (await getProviderAccounts({ strict: true })).find(a => a.id === accountId && a.usageAccess !== 'denied');
  if (!acc) return null;
  const raw = await readT3CacheRaw(acc);
  if (!parseT3Usage(raw, acc)) return null;
  const option = t3Options(acc, raw).find(o => o.reset.redeemable && o.reset.ref === ref);
  return option && { ...option, label: acc.label };
}
