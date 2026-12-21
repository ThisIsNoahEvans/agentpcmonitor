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

export const pcName = (pc) => clip(pc?.name || pc?.label || pc?.hostname || pc?.id || 'Unknown PC', 60);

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

// What the probes send (src/collectors/pcProbe.js):
//   Linux   memory.pressure = { someAvg10Pct, fullAvg10Pct }   (PSI stall percentages)
//   macOS   memory.pressure = { freePct }                       (memory_pressure free %)
//   Windows memory.pressure = null                               (falls back to memory use)
// A plain level string (or { level | state }) is accepted too.
export function memoryReading(pc) {
  const m = pc?.memory;
  if (!m || typeof m !== 'object') return null;
  const p = m.pressure;
  if (p && typeof p === 'object') {
    const some = Number(p.someAvg10Pct);
    const full = Number(p.fullAvg10Pct);
    if (Number.isFinite(some)) {
      const f = Number.isFinite(full) ? full : 0;
      return {
        via: 'psi', value: some,
        text: `Memory stalls ${pctText(some)} of the last 10 s${Number.isFinite(full) ? `, fully stalled ${pctText(full)}` : ''}`,
        raise: { warn: some >= 20 || f >= 5, critical: some >= 40 || f >= 15 },
        clear: { warn: some < 12 && f < 3, critical: some < 30 && f < 10 },
      };
    }
    const free = Number(p.freePct);
    if (Number.isFinite(free)) {
      return {
        via: 'free', value: free, text: `${pctText(free)} of memory free`,
        raise: { warn: free <= 15, critical: free <= 8 },
        clear: { warn: free > 20, critical: free > 12 },
      };
    }
  }
  const named = typeof p === 'string' ? p : p && typeof p === 'object' ? p.level ?? p.state : null;
  const level = typeof named === 'string' ? fromLevel(named, 'pressure', `Memory pressure ${named.toLowerCase()}`) : null;
  if (level) return level;
  const pct = m.total > 0 && Number.isFinite(m.used) ? (100 * m.used) / m.total : NaN;
  return numeric(pct, { warn: 92, critical: 97, warnClear: 85, criticalClear: 94 }, 'usage', `${pctText(pct)} of memory in use`);
}

// Linux and Windows send thermal.sensors = [{ name, tempC }]; macOS sends
// thermal.speedLimitPct (100 = not throttled). A level string or number is accepted too.
const TEMP = { warn: 90, critical: 100, warnClear: 82, criticalClear: 95 };

export function thermalReading(pc) {
  const t = pc?.thermal;
  if (t == null) return null;
  if (typeof t === 'string') return fromLevel(t, 'state', `Thermal state ${t.toLowerCase()}`);
  if (typeof t === 'number') return numeric(t, TEMP, 'temperature', `${Math.round(t)}°C`);
  if (typeof t !== 'object') return null;
  const limit = Number(t.speedLimitPct);
  if (t.speedLimitPct != null && Number.isFinite(limit)) {
    return {
      via: 'speed-limit', value: limit, text: `CPU speed limited to ${pctText(limit)}`,
      raise: { warn: limit <= 80, critical: limit <= 50 },
      clear: { warn: limit > 90, critical: limit > 60 },
    };
  }
  const sensors = (Array.isArray(t.sensors) ? t.sensors : []).filter((s) => Number.isFinite(s?.tempC) && s.tempC > -30 && s.tempC < 150);
  if (sensors.length) {
    const hottest = sensors.reduce((a, b) => (b.tempC > a.tempC ? b : a));
    return numeric(hottest.tempC, TEMP, 'temperature', `${Math.round(hottest.tempC)}°C${hottest.name ? ` (${clip(hottest.name, 30)})` : ''}`);
  }
  if (typeof t.state === 'string') return fromLevel(t.state, 'state', `Thermal state ${t.state.toLowerCase()}`);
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

  const VIA = {
    psi: 'Linux memory stall (PSI)', free: 'macOS memory pressure', pressure: 'Reported pressure level',
    usage: 'Used capacity', temperature: 'Sensor temperature', 'speed-limit': 'CPU speed limit', state: 'Reported state', battery: 'Battery',
  };
  const reading = (read, whyNot, { partialVia } = {}) => {
    const r = read(pc);
    if (!r) return sig('unavailable', whyNot);
    return sig(r.via === partialVia ? 'partial' : 'available', r.via === partialVia ? 'Memory use only; this OS reports no pressure level' : VIA[r.via] || r.via);
  };
  out.memory = reading(memoryReading, 'No memory reading', { partialVia: 'usage' });
  out.thermal = reading(thermalReading, 'No thermal reading from this OS or hardware');
  out.disk = reading(diskReading, 'No disk reading');
  out.battery = reading(batteryReading, 'No battery, or the OS did not report charging state');
  return out;
}
