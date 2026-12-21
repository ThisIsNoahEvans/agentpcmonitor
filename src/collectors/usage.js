// Per-project AI usage. T3 Code keeps no token or cost totals (its database only
// holds a context-window snapshot per thread), so this reads provider session
// logs and attributes usage to a T3 project by working directory.
import { readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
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
const AG_INPUT_KEY = '"input_tokens"';
const AG_OUTPUT_KEY = '"output_tokens"';
const AG_CACHE_KEY = '"cache_read_tokens"';
const AG_CACHE_WRITE_KEY = '"cache_write_tokens"';
const USAGE_DRIVERS = new Set(['claudeAgent', 'codex', 'antigravity', 'opencode', 'cursor']);

function nonNeg(v) {
  if (v === undefined || v === null) return 0;
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

function uriToPath(uri) {
  if (typeof uri !== 'string' || !uri) return null;
  if (uri.startsWith('file://')) {
    try { return fileURLToPath(uri); } catch { return null; }
  }
  return uri.startsWith('/') ? uri : null;
}

async function sqliteStamp(dbPath) {
  let st;
  try { st = await stat(dbPath); } catch { return null; }
  let walMtime = 0;
  let walSize = 0;
  try {
    const wst = await stat(`${dbPath}-wal`);
    walMtime = wst.mtimeMs;
    walSize = wst.size;
  } catch { /* no active WAL */ }
  return {
    mtimeMs: Math.max(st.mtimeMs, walMtime),
    size: st.size + walSize,
    stamp: `${st.mtimeMs}:${st.size}|${walMtime}:${walSize}`,
  };
}

function formatList(items) {
  if (items.length <= 1) return items[0] || '';
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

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

// Antigravity stores conversation -> workspace_uris in conversation_summaries.db.
export function loadAntigravityWorkspaces(dbPath, { strict = false } = {}) {
  const map = new Map();
  const parents = new Map();
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000');
    const rows = db.prepare('SELECT conversation_id, workspace_uris, parent_conversation_id FROM conversation_summaries').all();
    for (const r of rows) {
      if (!r.conversation_id) continue;
      if (r.parent_conversation_id) parents.set(r.conversation_id, r.parent_conversation_id);
      let uris;
      try { uris = JSON.parse(r.workspace_uris || '[]'); } catch { continue; }
      if (!Array.isArray(uris)) continue;
      for (const u of uris) {
        const p = uriToPath(u);
        if (p) { map.set(r.conversation_id, p); break; }
      }
    }
    // Fall back to parent conversation's workspace if a subagent lacks its own.
    for (const [cid, pid] of parents) {
      if (map.has(cid)) continue;
      let cur = pid;
      for (let hops = 0; cur && hops < 5; hops++) {
        if (map.has(cur)) { map.set(cid, map.get(cur)); break; }
        cur = parents.get(cur);
      }
    }
  } catch (error) {
    if (strict) throw error;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
  return map;
}

// Antigravity transcripts record per-step model calls (PLANNER_RESPONSE and CHECKPOINT
// compactions); input_tokens excludes cache_read_tokens. Keyed by convId + step_index.
export async function parseAntigravityFrom(file, byId = new Map(), offset = 0, { convId = null, cwd = null, includeMetadata = false } = {}) {
  const idPrefix = convId || file;
  const end = await readLinesFrom(file, offset, (line) => {
    let o;
    try { o = JSON.parse(line); } catch { return; }
    if (!o || typeof o !== 'object') return;
    if (o.input_tokens == null && o.output_tokens == null && o.cache_read_tokens == null && o.cache_write_tokens == null) return;
    const ts = Date.parse(o.created_at);
    if (!Number.isFinite(ts)) return;
    const input = nonNeg(o.input_tokens);
    const output = nonNeg(o.output_tokens);
    const cacheRead = nonNeg(o.cache_read_tokens);
    const cacheWrite = nonNeg(o.cache_write_tokens);
    if (input === null || output === null || cacheRead === null || cacheWrite === null) return;
    if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) return;
    if (includeMetadata && (!Number.isSafeInteger(o.step_index) || o.step_index < 0)) return;
    const step = o.step_index != null ? o.step_index : byId.size;
    const record = { ts, cwd, input, output, cacheRead, cacheWrite };
    if (includeMetadata) Object.assign(record, { session: convId, model: o.model ?? null });
    byId.set(`antigravity:${idPrefix}:${step}`, record);
  }, { needles: [AG_INPUT_KEY, AG_OUTPUT_KEY, AG_CACHE_KEY, AG_CACHE_WRITE_KEY] });
  return { byId, offset: end };
}

export async function parseAntigravityFile(file, opts = {}) {
  const { byId } = await parseAntigravityFrom(file, new Map(), 0, opts);
  return byId;
}

// OpenCode stores per-assistant-message token totals in SQLite. Reasoning tokens are
// separate from output tokens; child subagent sessions keep distinct messages with no rollup.
export function parseOpenCodeDb(dbPath, sinceMs = 0, { includeMetadata = false } = {}) {
  const records = new Map();
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000');
    const rows = db.prepare(`
      SELECT m.id, m.session_id, m.time_created, m.data, s.directory
      FROM message m
      LEFT JOIN session s ON s.id = m.session_id
      WHERE m.time_created >= ?
        AND json_valid(m.data)
        AND json_extract(m.data, '$.role') = 'assistant'
        AND json_extract(m.data, '$.tokens') IS NOT NULL
    `).all(sinceMs);
    for (const r of rows) {
      let d;
      try { d = JSON.parse(r.data); } catch { continue; }
      const t = d?.tokens;
      if (!t || typeof t !== 'object') continue;
      const input = nonNeg(t.input);
      const outBase = nonNeg(t.output);
      const reasoning = nonNeg(t.reasoning);
      const cacheRead = nonNeg(t.cache?.read);
      const cacheWrite = nonNeg(t.cache?.write);
      if (input === null || outBase === null || reasoning === null || cacheRead === null || cacheWrite === null) continue;
      const output = outBase + reasoning;
      if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) continue;
      const ts = Number.isFinite(d.time?.completed) ? d.time.completed : Number.isFinite(d.time?.created) ? d.time.created : r.time_created;
      if (!Number.isFinite(ts) || ts < sinceMs) continue;
      const cwd = d.path?.cwd || r.directory || null;
      const record = { ts, cwd, input, output, cacheRead, cacheWrite };
      if (includeMetadata) Object.assign(record, { session: r.session_id, model: d.modelID ?? null });
      records.set(`opencode:${r.id}`, record);
    }
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
  return records;
}

// Cursor Agent SDK stores per-run usage_json in sdk-agent-store/*/index.db.
// inputTokens includes cacheReadTokens (and cacheWriteTokens when input + output === total);
// reasoningTokens is already included in outputTokens.
export function parseCursorDb(dbPath, sinceMs = 0, { includeMetadata = false } = {}) {
  const records = new Map();
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000');
    const rows = db.prepare(`
      SELECT r.run_id, r.agent_id, r.usage_json, r.created_at, r.updated_at, r.finished_at, a.workspace_ref
      FROM runs r
      JOIN agents a ON a.agent_id = r.agent_id
      WHERE r.usage_json IS NOT NULL
    `).all();
    for (const r of rows) {
      let u;
      try { u = JSON.parse(r.usage_json); } catch { continue; }
      if (!u || typeof u !== 'object') continue;
      const rawInput = nonNeg(u.inputTokens);
      const output = nonNeg(u.outputTokens);
      const cacheRead = nonNeg(u.cacheReadTokens);
      const cacheWrite = nonNeg(u.cacheWriteTokens);
      const total = u.totalTokens == null ? null : nonNeg(u.totalTokens);
      if (rawInput === null || output === null || cacheRead === null || cacheWrite === null) continue;
      if (u.totalTokens != null && total === null) continue;
      let input;
      if (total !== null && rawInput + output === total) {
        input = Math.max(0, rawInput - cacheRead - cacheWrite);
      } else if (total !== null && rawInput + output + cacheRead + cacheWrite === total) {
        input = rawInput;
      } else {
        input = Math.max(0, rawInput - cacheRead);
      }
      if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) continue;
      const ts = Date.parse(r.finished_at || r.updated_at || r.created_at);
      if (!Number.isFinite(ts) || ts < sinceMs) continue;
      const record = { ts, cwd: r.workspace_ref || null, input, output, cacheRead, cacheWrite };
      if (includeMetadata) Object.assign(record, { session: r.agent_id, model: u.model ?? null });
      records.set(`cursor:${r.run_id}`, record);
    }
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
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

// Cache of conversation_id -> workspace path per Antigravity summaries DB.
const agWsCache = new Map();

async function getAntigravityWorkspaces(dbPath) {
  const st = await sqliteStamp(dbPath);
  if (!st) { agWsCache.delete(dbPath); return new Map(); }
  const cached = agWsCache.get(dbPath);
  if (cached && cached.stamp === st.stamp) return cached.map;
  const map = loadAntigravityWorkspaces(dbPath);
  agWsCache.set(dbPath, { stamp: st.stamp, map });
  return map;
}

async function antigravityLogFiles(accounts, sinceMs) {
  const dirs = new Set();
  let hasAg = false;
  for (const a of accounts) {
    if (a.kind === 'antigravity') {
      hasAg = true;
      if (a.acpDir) dirs.add(a.acpDir);
    }
  }
  const cliDir = expandHome(process.env.ANTIGRAVITY_CLI_HOME) || path.join(os.homedir(), '.gemini', 'antigravity-cli');
  if (hasAg || process.env.ANTIGRAVITY_CLI_HOME) dirs.add(cliDir);

  const liveDbs = new Set();
  const files = [];
  for (const dir of dirs) {
    const dbPath = path.join(dir, 'conversation_summaries.db');
    liveDbs.add(dbPath);
    const wsMap = await getAntigravityWorkspaces(dbPath);
    const brainDir = path.join(dir, 'brain');
    let convs = [];
    try { convs = await readdir(brainDir, { withFileTypes: true }); } catch { continue; }
    for (const c of convs) {
      if (!c.isDirectory()) continue;
      const f = path.join(brainDir, c.name, '.system_generated', 'logs', 'transcript.jsonl');
      try {
        const st = await stat(f);
        if (st.mtimeMs >= sinceMs) {
          files.push({ f, mtimeMs: st.mtimeMs, size: st.size, kind: 'antigravity', convId: c.name, cwd: wsMap.get(c.name) || null });
        }
      } catch { /* no transcript or vanished */ }
    }
  }
  for (const k of agWsCache.keys()) if (!liveDbs.has(k)) agWsCache.delete(k);
  return files;
}

async function opencodeDbFiles(accounts, sinceMs) {
  const paths = new Set();
  for (const a of accounts) {
    if (a.driver === 'opencode' && a.dataDir) paths.add(path.join(a.dataDir, 'opencode.db'));
  }
  const files = [];
  for (const f of paths) {
    const st = await sqliteStamp(f);
    if (st && st.mtimeMs >= sinceMs) files.push({ f, ...st, kind: 'opencode' });
  }
  return files;
}

async function cursorDbFiles(accounts, sinceMs) {
  const roots = new Set();
  for (const a of accounts) {
    if (a.driver === 'cursor' && a.homeDir) roots.add(path.join(a.homeDir, 'projects'));
  }
  const files = [];
  for (const root of roots) {
    let projects = [];
    try { projects = await readdir(root, { withFileTypes: true }); } catch { continue; }
    for (const p of projects) {
      if (!p.isDirectory()) continue;
      const storeRoot = path.join(root, p.name, 'sdk-agent-store');
      let stores = [];
      try { stores = await readdir(storeRoot, { withFileTypes: true }); } catch { continue; }
      for (const s of stores) {
        if (!s.isDirectory()) continue;
        const f = path.join(storeRoot, s.name, 'index.db');
        const st = await sqliteStamp(f);
        if (st && st.mtimeMs >= sinceMs) files.push({ f, ...st, kind: 'cursor' });
      }
    }
  }
  return files;
}

async function scan(now) {
  const accounts = await getProviderAccounts();
  const since = now - (WINDOW_DAYS + 1) * 86_400_000;
  const files = [
    ...await claudeLogFiles(accounts, since),
    ...await codexLogFiles(accounts, since),
    ...await antigravityLogFiles(accounts, since),
    ...await opencodeDbFiles(accounts, since),
    ...await cursorDbFiles(accounts, since),
  ];
  const live = new Set(files.map((x) => x.f));
  for (const k of fileCache.keys()) if (!live.has(k)) fileCache.delete(k);
  for (const x of files) {
    const c = fileCache.get(x.f);
    if (x.kind === 'opencode' || x.kind === 'cursor') {
      if (c && c.stamp === x.stamp) continue;
      try {
        const byId = x.kind === 'opencode' ? parseOpenCodeDb(x.f, since) : parseCursorDb(x.f, since);
        fileCache.set(x.f, { stamp: x.stamp, byId });
      } catch { /* unreadable */ }
      continue;
    }
    if (c && c.mtimeMs === x.mtimeMs && c.size === x.size) {
      // Refresh Antigravity cwd if conversation_summaries.db updated after transcript scan.
      if (x.kind === 'antigravity' && c.cwd !== x.cwd) {
        c.cwd = x.cwd;
        for (const r of c.byId.values()) r.cwd = x.cwd;
      }
      continue;
    }
    try {
      // Append-only logs resume from the last complete line; a shrunk or rewritten file starts over.
      const grew = c && x.size > c.size && c.offset <= x.size;
      const byId = grew ? c.byId : new Map();
      const from = grew ? c.offset : 0;
      if (x.kind === 'codex') {
        const st = grew ? c.st : { cwd: null, previous: { ...ZERO_TOTALS } };
        const offset = await parseCodexFrom(x.f, byId, st, from);
        fileCache.set(x.f, { mtimeMs: x.mtimeMs, size: x.size, offset, byId, st });
      } else if (x.kind === 'antigravity') {
        if (grew && c.cwd !== x.cwd) for (const r of byId.values()) r.cwd = x.cwd;
        const r = await parseAntigravityFrom(x.f, byId, from, { convId: x.convId, cwd: x.cwd });
        fileCache.set(x.f, { mtimeMs: x.mtimeMs, size: x.size, offset: r.offset, byId, cwd: x.cwd });
      } else {
        const r = await parseFile(x.f, byId, from);
        fileCache.set(x.f, { mtimeMs: x.mtimeMs, size: x.size, offset: r.offset, byId });
      }
    } catch { /* unreadable */ }
  }
  // Resumed sessions copy earlier history into new files, so de-duplicate by message/step/run id.
  const merged = new Map();
  for (const c of fileCache.values()) for (const [id, r] of c.byId) merged.set(id, r);
  const supported = accounts.filter((a) => USAGE_DRIVERS.has(a.driver));
  const providers = [...new Set(supported.map((a) => a.provider))];
  return { records: [...merged.values()], files: files.length, accounts: supported.length, providers };
}

let state = { updatedAt: 0, refreshing: false, usage: null };
let inFlight = null;

async function refresh() {
  const now = Date.now();
  const t3 = loadProjectRoots();
  const { records, files, accounts, providers } = await scan(now);
  const resolve = buildResolver(t3?.projects || [], t3?.roots || []);
  const rates = parseRates(process.env.USAGE_COST_PER_MTOK);
  state.usage = {
    ...summarizeUsage(records, resolve, { now, rates }),
    source: providers.length ? `${formatList(providers)} session logs` : 'Provider session logs',
    providers,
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
