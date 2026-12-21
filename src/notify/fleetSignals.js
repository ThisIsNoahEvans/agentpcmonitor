// Fleet agent signals: pure helpers that read one PC from `snapshot.pcs` and say
// what is known about it. Missing data stays distinct from "fine": every reading
// is `null` (unavailable) or a value, never a silent zero.
//
// A PC looks like { id, hostname, status, seen, threads, memory, disk, thermal,
// battery, extensions }. See docs/agents.md for the exact shapes accepted.

export const toMs = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v : null;
  if (typeof v === 'string' && v) {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  return null;
};

// Remote names, titles and URLs are untrusted: only web links are ever followed.
export function safeUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch {
    return null;
  }
}

export const clip = (value, max = 120) => {
  const s = String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

const WAITING = new Set(['waiting', 'blocked', 'awaiting_input', 'awaiting', 'pending']);
const RUNNING = new Set(['running', 'preparing', 'active', 'working']);

export function stateClass(state) {
  const s = String(state || '').toLowerCase();
  if (WAITING.has(s)) return 'waiting';
  if (RUNNING.has(s)) return 'running';
  return 'other';
}

export const pcName = (pc) => clip(pc?.hostname || pc?.id || 'Unknown PC', 60);

// The per-PC `extensions.agents` object written by src/fleet/agents.js collect().
// Anything malformed counts as absent, so one bad companion cannot break the page.
export function readExt(pc) {
  const e = pc?.extensions?.agents;
  if (!e || typeof e !== 'object' || e.v !== 1) return null;
  const t3 = e.t3 && typeof e.t3 === 'object' ? { available: Boolean(e.t3.available), reason: clip(e.t3.reason, 160) } : { available: false, reason: 'No T3 report' };
  const list = (x) => (Array.isArray(x) ? x.filter((r) => r && typeof r === 'object' && typeof r.id === 'string') : []);
  return {
    at: toMs(e.at),
    platform: clip(e.platform, 20),
    t3,
    runs: t3.available ? list(e.runs) : [],
    requests: t3.available ? list(e.requests) : [],
  };
}

// --- threads ---------------------------------------------------------------

// null when the PC has not reported threads (distinct from an empty array).
export function activeThreads(pc) {
  if (!Array.isArray(pc?.threads)) return null;
  return pc.threads.filter((t) => t && typeof t === 'object' && t.id != null).map((t) => ({
    id: String(t.id),
    title: clip(t.title || 'Untitled thread', 120),
    project: clip(t.project, 60),
    cls: stateClass(t.state),
    state: clip(t.state, 20),
    updatedAt: toMs(t.updatedAt),
    url: safeUrl(t.url),
  }));
}

export function waitKind(thread, ext) {
  const request = ext?.requests.find((r) => r.threadId === thread.id);
  const at = request ? toMs(request.at) : null;
  if (!request) return { kind: 'input', label: 'Needs you', at };
  return request.kind === 'user_input'
    ? { kind: 'question', label: 'Has a question', at }
    : { kind: 'approval', label: 'Needs approval', at };
}

// --- resources ---------------------------------------------------------------

// Each reading is { via, raise: { warn, critical }, clear: { warn, critical }, text } or null.
function numeric(pct, { warn, critical, warnClear, criticalClear }, via, text) {
  if (!Number.isFinite(pct)) return null;
  return {
    via, value: pct, text,
    raise: { warn: pct >= warn, critical: pct >= critical },
    clear: { warn: pct < warnClear, critical: pct < criticalClear },
  };
}

const LEVEL_OK = new Set(['normal', 'nominal', 'ok', 'low', 'none', 'green', 'fair']);
const LEVEL_WARN = new Set(['warn', 'warning', 'elevated', 'medium', 'yellow', 'serious', 'hot', 'throttled', 'high']);
const LEVEL_CRITICAL = new Set(['critical', 'urgent', 'severe', 'red', 'shutdown']);

function fromLevel(raw, via, text) {
  const level = String(raw ?? '').toLowerCase();
  const critical = LEVEL_CRITICAL.has(level);
  const warn = critical || LEVEL_WARN.has(level);
  if (!warn && !LEVEL_OK.has(level)) return null; // unknown wording: say nothing rather than guess
  return { via, value: level, text, raise: { warn, critical }, clear: { warn: !warn, critical: !critical } };
}

const pctText = (p) => `${Math.round(p)}%`;

export function memoryReading(pc) {
  const m = pc?.memory;
  if (!m || typeof m !== 'object') return null;
  const p = m.pressure && typeof m.pressure === 'object' ? m.pressure.level ?? m.pressure.state : m.pressure;
  const level = typeof p === 'string' ? fromLevel(p, 'pressure', `memory pressure ${p.toLowerCase()}`) : null;
  if (level) return level;
  const pct = m.total > 0 && Number.isFinite(m.used) ? (100 * m.used) / m.total : NaN;
  return numeric(pct, { warn: 92, critical: 97, warnClear: 85, criticalClear: 94 }, 'usage', `${pctText(pct)} of memory in use`);
}

export function thermalReading(pc) {
  const t = pc?.thermal;
  if (t == null) return null;
  if (typeof t === 'string') return fromLevel(t, 'state', `thermal state ${t.toLowerCase()}`);
  if (typeof t === 'number') return numeric(t, { warn: 90, critical: 100, warnClear: 82, criticalClear: 95 }, 'temperature', `${Math.round(t)}°C`);
  if (typeof t === 'object') {
    const byState = typeof t.state === 'string' ? fromLevel(t.state, 'state', `thermal state ${t.state.toLowerCase()}`) : null;
    if (byState) return byState;
    const c = Number(t.tempC ?? t.temp);
    return numeric(c, { warn: 90, critical: 100, warnClear: 82, criticalClear: 95 }, 'temperature', `${Math.round(c)}°C`);
  }
  return null;
}

export function diskReading(pc) {
  const d = pc?.disk;
  if (!d || !(d.total > 0) || !Number.isFinite(d.used)) return null;
  const pct = (100 * d.used) / d.total;
  return numeric(pct, { warn: 90, critical: 96, warnClear: 87, criticalClear: 93 }, 'usage', `${d.root ? `${clip(d.root, 30)} ` : 'System drive '}${pctText(pct)} full`);
}

// Only a battery that reports `charging` explicitly can be judged; a desktop has none.
export function batteryReading(pc) {
  const b = pc?.battery;
  if (!b || !Number.isFinite(b.percent) || typeof b.charging !== 'boolean') return null;
  const drain = !b.charging;
  return {
    via: 'battery', value: b.percent, text: `${pctText(b.percent)} left, not charging`,
    raise: { warn: drain && b.percent <= 15, critical: drain && b.percent <= 5 },
    clear: { warn: b.charging || b.percent > 20, critical: b.charging || b.percent > 8 },
  };
}

export const READERS = { memory: memoryReading, thermal: thermalReading, disk: diskReading, battery: batteryReading };

// --- what each machine can tell us -----------------------------------------

// Every signal is 'available', 'partial' (inferred or approximate) or 'unavailable',
// each with a one-line reason, so the UI never shows an empty value as healthy.
export function availability(pc, { local = false } = {}) {
  const threads = activeThreads(pc);
  const ext = readExt(pc);
  const sig = (state, note) => ({ state, note });
  const out = {};

  out.input = threads ? sig('available', 'Waiting threads from T3 Code') : sig('unavailable', 'This PC has not reported T3 threads');
  if (!threads) out.stalled = sig('unavailable', 'Needs T3 thread data');
  else {
    const running = threads.filter((t) => t.cls === 'running');
    const undated = running.filter((t) => t.updatedAt == null).length;
    out.stalled = running.length && undated === running.length ? sig('unavailable', 'Threads carry no update time')
      : undated ? sig('partial', `${undated} running thread${undated === 1 ? '' : 's'} without an update time`) : sig('available', 'Running threads with update times');
  }
  out.completion = ext?.t3.available ? sig('available', 'Run outcomes from the T3 database')
    : threads ? sig('partial', ext ? `Inferred from threads ending (${ext.t3.reason || 'T3 database unreadable'})` : 'Inferred from threads ending; outcome unknown')
      : sig('unavailable', 'Needs T3 thread data');
  out.disconnect = local ? sig('unavailable', 'This is the monitor’s own PC') : sig('available', 'Connection status');

  const reading = (fn, whyNot) => {
    const r = fn(pc);
    return r ? sig(r.via === 'usage' && fn === memoryReading ? 'partial' : 'available', r.via === 'usage' && fn === memoryReading ? 'Memory use only; the OS reports no pressure level' : `Reported as ${r.via}`) : sig('unavailable', whyNot);
  };
  out.memory = reading(memoryReading, 'No memory reading');
  out.thermal = reading(thermalReading, 'No thermal state or temperature reported on this OS');
  out.disk = reading(diskReading, 'No disk reading');
  out.battery = reading(batteryReading, 'No battery reported (a desktop, or the OS does not expose it)');
  return out;
}
