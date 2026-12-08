// Per-project AI usage. T3 Code keeps no token or cost totals (its database only
// holds a context-window snapshot per thread), so this reads provider session
// logs and attributes usage to a T3 project by working directory.
import { readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expandHome } from '../env.js';
import { readLinesFrom } from './lineReader.js';
import { getProviderAccounts } from './providers.js';
import { buildResolver, parseProjectBudgets, parseRates, parseTokens, summarizeUsage } from './usageCore.js';

const T3_HOME = expandHome(process.env.T3CODE_HOME) || path.join(os.homedir(), '.t3');
const STATE_DB = expandHome(process.env.T3_STATE_DB) || path.join(T3_HOME, 'userdata', 'statev2.sqlite');
const REFRESH_MS = 60_000;
const WINDOW_DAYS = 30;
const USAGE_KEY = '"usage"';
const ASSISTANT_KEY = '"assistant"';
const TOKEN_COUNT_KEY = '"token_count"';
const SESSION_META_KEY = '"session_meta"';
const TURN_CONTEXT_KEY = '"turn_context"';

export function usageBudgets(env = process.env) {
  return {
    daily: parseTokens(env.USAGE_BUDGET_DAILY),
    weekly: parseTokens(env.USAGE_BUDGET_WEEKLY),
    projectDaily: parseProjectBudgets(env.USAGE_BUDGET_PROJECTS),
  };
}

function loadProjectRoots() {
  let db;
  try {
    db = new DatabaseSync(STATE_DB, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000');
    const projects = db.prepare('SELECT project_id AS id, title, workspace_root AS root FROM projection_projects').all();
    const threads = db.prepare(`SELECT project_id AS projectId, json_extract(payload_json, '$.worktreePath') AS path FROM orchestration_v2_projection_threads WHERE json_extract(payload_json, '$.worktreePath') IS NOT NULL`).all();
    // Deleted threads and projects stay in, so their past usage keeps its project.
    const roots = [...projects.map((p) => ({ path: p.root, projectId: p.id })), ...threads];
    return { projects: projects.map(({ id, title }) => ({ id, title })), roots };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

// Per-file parse cache keyed by path; reparsed only when mtime or size changes.
const fileCache = new Map();

// Parses a Claude log from `offset`, appending to `byId`. Session logs are append-only, so
// a growing file only costs the bytes added since the last scan.
export async function parseFile(file, byId = new Map(), offset = 0) {
  const end = await readLinesFrom(file, offset, (line) => {
    let o;
    try { o = JSON.parse(line); } catch { return; }
    const u = o?.message?.usage;
    const ts = Date.parse(o.timestamp);
    if (o.type !== 'assistant' || !u || !Number.isFinite(ts)) return;
    // Streamed messages repeat with growing totals; the last line per id wins.
    byId.set(o.message.id || o.uuid || `${file}:${byId.size}`, {
      ts, cwd: o.cwd || null, input: u.input_tokens || 0, output: u.output_tokens || 0,
      cacheRead: u.cache_read_input_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0,
    });
  }, { needles: [USAGE_KEY, ASSISTANT_KEY], every: true });
  return { byId, offset: end };
}

const CODEX_KEYS = ['input_tokens', 'cached_input_tokens', 'output_tokens'];
const ZERO_TOTALS = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 };

// Codex reports cumulative session totals; cache reads are included in input. `st` carries
// { cwd, previous } between incremental passes.
export async function parseCodexFrom(file, records, st, offset) {
  const end = await readLinesFrom(file, offset, (line) => {
    let o;
    try { o = JSON.parse(line); } catch { return; }
    if (o.type === 'session_meta' || o.type === 'turn_context') st.cwd = o.payload?.cwd || st.cwd;
    if (o.type !== 'event_msg' || o.payload?.type !== 'token_count') return;
    const total = o.payload.info?.total_token_usage;
    const ts = Date.parse(o.timestamp);
    if (!total || !Number.isFinite(ts)) return;
    if (CODEX_KEYS.some((k) => !Number.isFinite(total[k]) || total[k] < 0)) return;
    // A restarted counter starts a new sequence rather than producing negative usage.
    if (CODEX_KEYS.some((k) => total[k] < st.previous[k])) st.previous = { ...ZERO_TOTALS };
    const input = total.input_tokens - st.previous.input_tokens;
    const cacheRead = total.cached_input_tokens - st.previous.cached_input_tokens;
    const output = total.output_tokens - st.previous.output_tokens;
    st.previous = Object.fromEntries(CODEX_KEYS.map((k) => [k, total[k]]));
    records.set(`codex:${file}:${records.size}`, { ts, cwd: st.cwd, input: Math.max(0, input - cacheRead), output, cacheRead, cacheWrite: 0 });
  }, { needles: [TOKEN_COUNT_KEY, SESSION_META_KEY, TURN_CONTEXT_KEY] });
  return end;
}

export async function parseCodexFile(file) {
  const records = new Map();
  await parseCodexFrom(file, records, { cwd: null, previous: { ...ZERO_TOTALS } }, 0);
  return records;
}

async function codexLogFiles(accounts, sinceMs) {
  const dirs = new Set(accounts.filter((a) => a.kind === 'codex' && a.homeDir).map((a) => path.join(a.homeDir, 'sessions')));
  const files = [];
  async function walk(dir) {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const f = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(f);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try { const st = await stat(f); if (st.mtimeMs >= sinceMs) files.push({ f, mtimeMs: st.mtimeMs, size: st.size, kind: 'codex' }); } catch { /* file vanished */ }
      }
    }
  }
  for (const dir of dirs) await walk(dir);
  return files;
}

async function claudeLogFiles(accounts, sinceMs) {
  const dirs = new Set();
  for (const a of accounts) if (a.kind === 'claude' && a.homeDir) dirs.add(path.join(a.homeDir, 'projects'));
  const files = [];
  for (const dir of dirs) {
    let subs = [];
    try { subs = await readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const d of subs) {
      if (!d.isDirectory()) continue;
      let names = [];
      try { names = await readdir(path.join(dir, d.name)); } catch { continue; }
      for (const n of names) {
        if (!n.endsWith('.jsonl')) continue;
        const f = path.join(dir, d.name, n);
        try {
          const st = await stat(f);
          if (st.mtimeMs >= sinceMs) files.push({ f, mtimeMs: st.mtimeMs, size: st.size });
        } catch { /* file vanished */ }
      }
    }
  }
  return files;
}

async function scan(now) {
  const accounts = await getProviderAccounts();
  const since = now - (WINDOW_DAYS + 1) * 86_400_000;
  const files = [...await claudeLogFiles(accounts, since), ...await codexLogFiles(accounts, since)];
  const live = new Set(files.map((x) => x.f));
  for (const k of fileCache.keys()) if (!live.has(k)) fileCache.delete(k);
  for (const x of files) {
    const c = fileCache.get(x.f);
    if (c && c.mtimeMs === x.mtimeMs && c.size === x.size) continue;
    try {
      // Append-only logs resume from the last complete line; a shrunk or rewritten file starts over.
      const grew = c && x.size > c.size && c.offset <= x.size;
      const byId = grew ? c.byId : new Map();
      const from = grew ? c.offset : 0;
      if (x.kind === 'codex') {
        const st = grew ? c.st : { cwd: null, previous: { ...ZERO_TOTALS } };
        const offset = await parseCodexFrom(x.f, byId, st, from);
        fileCache.set(x.f, { mtimeMs: x.mtimeMs, size: x.size, offset, byId, st });
      } else {
        const r = await parseFile(x.f, byId, from);
        fileCache.set(x.f, { mtimeMs: x.mtimeMs, size: x.size, offset: r.offset, byId });
      }
    } catch { /* unreadable */ }
  }
  // Resumed sessions copy earlier history into new files, so de-duplicate by message id.
  const merged = new Map();
  for (const c of fileCache.values()) for (const [id, r] of c.byId) merged.set(id, r);
  return { records: [...merged.values()], files: files.length, accounts: accounts.filter((a) => a.kind === 'claude' || a.kind === 'codex').length };
}

let state = { updatedAt: 0, refreshing: false, usage: null };
let inFlight = null;

async function refresh() {
  const now = Date.now();
  const t3 = loadProjectRoots();
  const { records, files, accounts } = await scan(now);
  const resolve = buildResolver(t3?.projects || [], t3?.roots || []);
  const rates = parseRates(process.env.USAGE_COST_PER_MTOK);
  state.usage = {
    ...summarizeUsage(records, resolve, { now, rates }),
    source: 'Claude and Codex session logs',
    t3Projects: Boolean(t3),
    files, accounts,
    hasCost: Boolean(rates),
    budgets: usageBudgets(),
  };
  state.updatedAt = now;
}

// Cheap, synchronous: returns the last result and refreshes in the background.
export function collectUsage() {
  if (!inFlight && Date.now() - state.updatedAt >= REFRESH_MS) {
    state.refreshing = true;
    inFlight = refresh()
      .catch((err) => console.error('[usage error]', err.message))
      .finally(() => { inFlight = null; state.refreshing = false; if (!state.updatedAt) state.updatedAt = Date.now() - REFRESH_MS + 10_000; });
  }
  return { ...(state.usage || { projects: [], total: null, dailyTotals: [] }), updatedAt: state.usage ? state.updatedAt : null, refreshing: state.refreshing };
}
