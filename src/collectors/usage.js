// Per-project AI usage. T3 Code keeps no token or cost totals (its database only
// holds a context-window snapshot per thread), so this reads Claude's own session
// logs and attributes each message to a T3 project by working directory.
import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { expandHome } from '../env.js';
import { getProviderAccounts } from './providers.js';
import { buildResolver, parseProjectBudgets, parseRates, parseTokens, summarizeUsage } from './usageCore.js';

const T3_HOME = expandHome(process.env.T3CODE_HOME) || path.join(os.homedir(), '.t3');
const STATE_DB = expandHome(process.env.T3_STATE_DB) || path.join(T3_HOME, 'userdata', 'statev2.sqlite');
const REFRESH_MS = 60_000;
const WINDOW_DAYS = 30;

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

async function parseFile(file) {
  const byId = new Map();
  const rl = readline.createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.includes('"usage"') || !line.includes('"assistant"')) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const u = o?.message?.usage;
    const ts = Date.parse(o.timestamp);
    if (o.type !== 'assistant' || !u || !Number.isFinite(ts)) continue;
    // Streamed messages repeat with growing totals; the last line per id wins.
    byId.set(o.message.id || o.uuid || `${file}:${byId.size}`, {
      ts, cwd: o.cwd || null, input: u.input_tokens || 0, output: u.output_tokens || 0,
      cacheRead: u.cache_read_input_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0,
    });
  }
  return byId;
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
  const files = await claudeLogFiles(accounts, now - (WINDOW_DAYS + 1) * 86_400_000);
  const live = new Set(files.map((x) => x.f));
  for (const k of fileCache.keys()) if (!live.has(k)) fileCache.delete(k);
  for (const x of files) {
    const c = fileCache.get(x.f);
    if (c && c.mtimeMs === x.mtimeMs && c.size === x.size) continue;
    try { fileCache.set(x.f, { mtimeMs: x.mtimeMs, size: x.size, byId: await parseFile(x.f) }); } catch { /* unreadable */ }
  }
  // Resumed sessions copy earlier history into new files, so de-duplicate by message id.
  const merged = new Map();
  for (const c of fileCache.values()) for (const [id, r] of c.byId) merged.set(id, r);
  return { records: [...merged.values()], files: files.length, accounts: accounts.filter((a) => a.kind === 'claude').length };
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
    source: 'Claude session logs',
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
