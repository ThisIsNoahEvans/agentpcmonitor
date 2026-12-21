import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { getProviderAccounts } from '../collectors/providers.js';
import { scanProviderStores } from './analytics-provider-stores.js';
import { readLinesFrom } from '../collectors/lineReader.js';

export const DAY = 86_400_000;
export const TOKEN_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite'];

export function jsonObject(raw) {
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {}
  return {};
}

export function lookup(object, key) {
  return Object.hasOwn(object, key) ? object[key] : undefined;
}

function tokens(...values) {
  if (!values.every((n) => Number.isSafeInteger(n) && n >= 0) || !values.some(Boolean)) return null;
  return Object.fromEntries(TOKEN_FIELDS.map((field, i) => [field, values[i]]));
}

export function parseEvent(provider, line, state) {
  let event;
  try { event = JSON.parse(line); } catch { return null; }
  const ts = Date.parse(event?.timestamp);
  if (provider === 'Claude') {
    const message = event?.message;
    if (event?.type !== 'assistant' || !message?.usage || !message.id || !event.sessionId || !Number.isFinite(ts)) return null;
    const usage = message.usage;
    const counts = tokens(usage.input_tokens, usage.output_tokens, usage.cache_read_input_tokens ?? 0, usage.cache_creation_input_tokens ?? 0);
    return counts && { id: message.id, session: event.sessionId, model: message.model ?? null, cwd: event.cwd, ts, ...counts };
  }

  const payload = event?.payload;
  if (event?.type === 'session_meta') {
    state.session = payload?.id ?? state.session;
    state.cwd = payload?.cwd ?? state.cwd;
  }
  if (event?.type === 'turn_context') {
    state.model = payload?.model ?? null;
    state.cwd = payload?.cwd ?? state.cwd;
  }
  if (event?.type !== 'event_msg' || payload?.type !== 'token_count' || !state.session || !Number.isFinite(ts)) return null;
  const total = payload.info?.total_token_usage;
  const values = [total?.input_tokens, total?.cached_input_tokens, total?.output_tokens];
  if (!values.every((n) => Number.isSafeInteger(n) && n >= 0) || values[1] > values[0]) return null;
  const prev = state.previous ?? [0, 0, 0];
  const reset = values.some((n, i) => n < prev[i]);
  const [input, cached, output] = values.map((n, i) => reset ? n : n - prev[i]);
  state.previous = values;
  const counts = tokens(Math.max(0, input - cached), output, cached, 0);
  return counts && { id: JSON.stringify([event.timestamp, values]), session: state.session, model: state.model ?? null, cwd: state.cwd, ts, ...counts };
}

async function* logFiles(dir, coverage) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); }
  catch { coverage.incomplete = true; return; }
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* logFiles(file, coverage);
    if (entry.isFile() && entry.name.endsWith('.jsonl')) yield file;
  }
}

const cache = new Map();

async function readSession(file, provider, since) {
  const info = await stat(file);
  if (info.mtimeMs < since) return [];
  const key = JSON.stringify([provider, file]);
  let entry = cache.get(key);
  if (!entry || entry.ino !== info.ino || info.size < entry.offset ||
      (info.size === entry.size && info.mtimeMs !== entry.mtimeMs)) {
    entry = { ino: info.ino, records: new Map(), state: {}, offset: 0 };
  }
  if (entry.size !== info.size || entry.mtimeMs !== info.mtimeMs) {
    const state = { ...entry.state };
    const changes = new Map();
    const offset = await readLinesFrom(file, entry.offset, (line) => {
      const event = parseEvent(provider, line, state);
      if (event?.ts >= since) changes.set(JSON.stringify([event.session, event.id]), event);
    }, { needles: provider === 'Claude' ? ['"usage"'] : ['"session_meta"', '"turn_context"', '"token_count"'] });
    for (const [id, event] of changes) entry.records.set(id, event);
    Object.assign(entry, { state, offset, size: info.size, mtimeMs: info.mtimeMs });
    cache.set(key, entry);
  }
  for (const [id, event] of entry.records) if (event.ts < since) entry.records.delete(id);
  return entry.records.values();
}

export async function scanSessions(accounts, since, { loadAccounts = getProviderAccounts } = {}) {
  // Older collectors pass only allowed accounts. Discover denied aliases too,
  // without adding any newly discovered allowed accounts to this scan.
  const deniedAccounts = (await loadAccounts()).filter((account) => account.usageAccess === 'denied');
  const scanAccounts = [...accounts, ...deniedAccounts];
  const roots = new Map();
  const denied = new Set();
  for (const account of scanAccounts) {
    const dir = { claude: 'projects', codex: 'sessions' }[account.kind];
    if (!dir || !account.homeDir) continue;
    const root = path.resolve(account.homeDir, dir);
    if (account.usageAccess === 'denied') denied.add(root);
    roots.set(root, account.provider);
  }
  const { records, sources } = await scanProviderStores(scanAccounts, since);
  const live = new Set();
  for (const [root, provider] of roots) {
    const coverage = { provider, incomplete: denied.has(root) };
    sources.push(coverage);
    if (coverage.incomplete) continue;
    for await (const file of logFiles(root, coverage)) {
      live.add(JSON.stringify([provider, file]));
      try {
        for (const event of await readSession(file, provider, since)) records.push({ provider, ...event });
      } catch { coverage.incomplete = true; }
    }
  }
  for (const key of cache.keys()) if (!live.has(key)) cache.delete(key);
  return { records, sources };
}

export const ANALYTICS_MAX_BYTES = 256 * 1024;

// Records arrive newest first. Budget the envelope and account metadata before
// retaining a prefix of records, and reserve room for the truncation flag.
export function fitAnalyticsPayload(payload) {
  if (Buffer.byteLength(JSON.stringify(payload)) <= ANALYTICS_MAX_BYTES) return payload;
  const result = { ...payload, truncated: true, records: [], accounts: [], sources: [] };
  let remaining = ANALYTICS_MAX_BYTES - Buffer.byteLength(JSON.stringify(result));
  for (const field of ['sources', 'accounts', 'records']) {
    for (const item of payload[field]) {
      const bytes = Buffer.byteLength(JSON.stringify(item)) + Number(result[field].length > 0);
      if (bytes > remaining) break;
      result[field].push(item);
      remaining -= bytes;
    }
  }
  return result;
}
