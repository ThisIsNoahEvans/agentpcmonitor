// Fleet agent engine: turns `snapshot.pcs` into a unified inbox, an activity
// timeline and notifications for every machine, the monitor's own included.
//
// All clocks are injected and all I/O goes through `dataDir`, so the engine runs
// against fixtures in tests. It never touches the network or runs commands: the
// only outward effect is the `notify` function it is given.
import fs from 'node:fs/promises';
import path from 'node:path';
import { cleanQuietHours, inQuietHours, isValidTimeZone, snoozeUntil } from './delivery.js';
import { DAY_MS, dueRun, lastScheduled, parseTime, validTimeZone } from './digest.js';
import { legacyDigestEnabled } from './fleetBridge.js';
import {
  READERS, activeThreads, availability, clip, pcName, readExt, safeUrl, toMs, waitKind,
} from './fleetSignals.js';

export const FLEET_CATEGORIES = [
  { id: 'input', label: 'Agent needs you', hint: 'Approvals and questions waiting on any machine' },
  { id: 'stalled', label: 'Agent looks stalled', hint: 'A running thread with no activity for a while' },
  { id: 'done', label: 'Agent finished or failed', hint: 'Runs over 2 minutes and any failure' },
  { id: 'offline', label: 'PC disconnected', hint: 'A machine stops responding, and when it returns' },
  { id: 'resources', label: 'Memory, thermal, disk, battery', hint: 'Sustained warnings only' },
];
const CATEGORY_IDS = FLEET_CATEGORIES.map((c) => c.id);

const FILE = 'fleet-agents.json';
const TIMELINE_MAX = 300;
const LOG_MAX = 100;
const SEEN_MAX = 2000;
const ACK_MAX = 200;
const GROUP_MS = 10_000;
const MAX_SEPARATE = 4;
const SAVE_EVERY_MS = 10_000;
const FORGET_MS = 6 * 3_600_000;
const REMIND_MS = 30 * 60_000;
const OFFLINE_HOLD_SEC = 60;

// What the host's own notifier already pushes for the monitor's own PC. The engine
// still shows these in the inbox and timeline, but never pushes them a second time.
const COVERED_ON_LOCAL = new Set(['memory', 'disk']);

const HOLD = {
  memory: [120, 30], thermal: [300, 60], disk: [60, 30], battery: [60, 30],
};
const RESOURCE_COPY = {
  memory: { warn: 'memory under pressure', critical: 'memory nearly exhausted' },
  thermal: { warn: 'running hot', critical: 'overheating' },
  disk: { warn: 'disk filling up', critical: 'disk almost full' },
  battery: { warn: 'battery low', critical: 'battery critically low' },
};
const GROUP_COPY = {
  input: (n, pc) => `${pc}: ${n} agents need you`,
  stalled: (n, pc) => `${pc}: ${n} agents look stalled`,
  done: (n, pc) => `${pc}: ${n} agent runs ended`,
  offline: (n, pc) => `${pc}: ${n} connection changes`,
  resources: (n, pc) => `${pc}: ${n} resource warnings`,
};

const num = (v, fallback) => (Number.isFinite(Number(v)) && v !== '' && v != null ? Number(v) : fallback);
const defaultTz = (env) => (validTimeZone(env.APM_DIGEST_TZ) ? env.APM_DIGEST_TZ : Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function defaultSettings(env) {
  const tz = defaultTz(env);
  const off = /^off$/i.test(env.APM_DIGEST_TIME || '');
  const time = parseTime(env.APM_DIGEST_TIME || '08:00') || { hour: 8, minute: 0 };
  return {
    quiet: cleanQuietHours({ enabled: false, tz }),
    bypassInput: false,
    snoozes: {},
    summaries: {
      morning: { enabled: !off, time: `${String(time.hour).padStart(2, '0')}:${String(time.minute).padStart(2, '0')}`, tz },
      overnight: { enabled: true },
    },
  };
}

function freshState(now, env) {
  return {
    v: 1,
    since: now,
    settings: defaultSettings(env),
    threads: {}, // `${pc}:${thread}` -> what we last saw
    pcs: {}, // pcId -> { seeded }
    active: {}, // condition key -> { seenAt, pc, absentClears }
    seen: [],
    timeline: [],
    log: [],
    outbox: [],
    acked: {},
    summary: { morning: now, overnight: now, last: {} },
  };
}

// Merge saved state over fresh defaults, ignoring anything of the wrong shape.
function restore(saved, now, env) {
  const base = freshState(now, env);
  if (!saved || typeof saved !== 'object' || saved.v !== 1) return base;
  const arr = (x) => (Array.isArray(x) ? x : []);
  const obj = (x) => (x && typeof x === 'object' && !Array.isArray(x) ? x : {});
  const s = {
    ...base,
    since: toMs(saved.since) || base.since,
    threads: obj(saved.threads), pcs: obj(saved.pcs), active: obj(saved.active),
    seen: arr(saved.seen).filter((x) => typeof x === 'string'),
    timeline: arr(saved.timeline).filter((e) => e && typeof e.id === 'string'),
    log: arr(saved.log).filter((e) => e && typeof e.id === 'string'),
    outbox: arr(saved.outbox).filter((e) => e && typeof e.id === 'string'),
    acked: obj(saved.acked),
    summary: { ...base.summary, ...obj(saved.summary), last: obj(saved.summary?.last) },
  };
  const st = obj(saved.settings);
  try { s.settings.quiet = cleanQuietHours(st.quiet); } catch { /* keep default */ }
  s.settings.bypassInput = st.bypassInput === true;
  s.settings.snoozes = Object.fromEntries(Object.entries(obj(st.snoozes)).filter(([, v]) => Number.isFinite(v)));
  const m = obj(obj(st.summaries).morning);
  if (typeof m.enabled === 'boolean') s.settings.summaries.morning.enabled = m.enabled;
  if (parseTime(m.time)) s.settings.summaries.morning.time = m.time;
  if (validTimeZone(m.tz)) s.settings.summaries.morning.tz = m.tz;
  if (typeof obj(obj(st.summaries).overnight).enabled === 'boolean') s.settings.summaries.overnight.enabled = st.summaries.overnight.enabled;
  return s;
}

export function createFleetAgents({ dataDir, notify: initialNotify = null, env = process.env, now: start = Date.now(), deferDelivery = false } = {}) {
  const stallMs = num(env.APM_STUCK_MIN, 15) * 60_000;
  const minRunMs = num(env.APM_MIN_RUN_SEC, 120) * 1000;
  const file = dataDir ? path.join(dataDir, FILE) : null;

  let notify = initialNotify;
  let state = freshState(start, env);
  let loaded = false;
  let dirty = false;
  let lastSave = 0;
  let sending = false;
  const inflight = new Set(); // background deliveries, so settled() waits for all of them
  let writing = Promise.resolve(); // saves run one at a time: they share one temp file
  let lastView = null;
  let seenIds = new Set();
  const pending = new Map(); // condition key -> first time it was seen true

  // --- persistence ---------------------------------------------------------

  async function load(now = start) {
    if (loaded) return;
    loaded = true;
    if (!file) return;
    try {
      state = restore(JSON.parse(await fs.readFile(file, 'utf8')), now, env);
    } catch (err) {
      if (err.code !== 'ENOENT') console.error(`[fleet agents] ignoring unreadable state: ${err.message}`);
      state = freshState(now, env);
      dirty = true;
    }
    seenIds = new Set(state.seen);
  }

  function save(now, force = false) {
    if (!file || !dirty || (!force && now - lastSave < SAVE_EVERY_MS)) return writing;
    dirty = false;
    lastSave = now;
    const data = JSON.stringify(state);
    writing = writing.then(async () => {
      try {
        await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
        await fs.writeFile(`${file}.tmp`, data, { mode: 0o600 });
        await fs.rename(`${file}.tmp`, file);
      } catch (err) {
        dirty = true;
        console.error(`[fleet agents] could not save state: ${err.message}`);
      }
    });
    return writing;
  }

  const touch = () => { dirty = true; };

  // --- events, timeline and alerts ------------------------------------------

  const seenSet = () => seenIds;
  function markSeen(id) {
    seenIds.add(id);
    state.seen.push(id);
    if (state.seen.length > SEEN_MAX) {
      for (const old of state.seen.splice(0, state.seen.length - SEEN_MAX)) seenIds.delete(old);
    }
    touch();
  }

  function addTimeline(e) {
    if (state.timeline.some((x) => x.id === e.id)) return;
    state.timeline.push(e);
    state.timeline.sort((a, b) => a.at - b.at);
    if (state.timeline.length > TIMELINE_MAX) state.timeline.splice(0, state.timeline.length - TIMELINE_MAX);
    touch();
  }

  const sigCategory = { input: 'input', stalled: 'stalled', done: 'done', offline: 'offline' };

  // Records the event on the timeline and returns the alert candidate for it.
  function emit(ev, out, { alert = true } = {}) {
    const severity = ev.severity || 'info';
    addTimeline({
      id: ev.id, at: ev.at, pcId: ev.pcId, pcName: ev.pcName, type: ev.type || ev.signal,
      severity, title: clip(ev.title, 140), detail: clip(ev.body, 200), url: ev.url || null, threadId: ev.threadId || null,
    });
    if (!alert) return;
    out.push({
      id: ev.id, key: ev.key || ev.id, pcId: ev.pcId, pcName: ev.pcName, signal: ev.signal, covered: Boolean(ev.covered),
      category: sigCategory[ev.signal] || 'resources', severity,
      title: clip(ev.title, 140), body: clip(ev.body, 200), url: ev.url || null, at: ev.at,
    });
  }

  // --- conditions: raise after a hold, once, until cleared -------------------

  function runConditions(conds, now, unreachable, out) {
    const present = new Set();
    for (const c of conds) {
      present.add(c.key);
      const active = state.active[c.key];
      if (active) {
        active.seenAt = now;
        if (c.clear) {
          delete state.active[c.key];
          touch();
          if (c.recovery) emit({ ...c, ...c.recovery, id: `${c.key}:ok@${now}`, severity: 'info', at: now }, out);
        }
      } else if (c.raise) {
        if (!pending.has(c.key)) pending.set(c.key, now);
        if (now - pending.get(c.key) >= c.holdSec * 1000) {
          pending.delete(c.key);
          state.active[c.key] = { seenAt: now, pc: c.pcId, absentClears: Boolean(c.absentClears) };
          touch();
          emit({ ...c, id: `${c.key}@${now}`, at: now }, out);
        }
      } else {
        pending.delete(c.key);
      }
    }
    for (const key of [...pending.keys()]) if (!present.has(key)) pending.delete(key);
    for (const [key, a] of Object.entries(state.active)) {
      if (present.has(key)) continue;
      // A machine we cannot reach tells us nothing, so its conditions stand as they were.
      if (unreachable.has(a.pc)) { a.seenAt = now; continue; }
      if (a.absentClears || now - a.seenAt > FORGET_MS) {
        delete state.active[key];
        touch();
      }
    }
  }

  // --- per-PC observation ----------------------------------------------------

  function observeThreads(pc, name, ext, threads, now, out) {
    const pcId = String(pc.id);
    const first = !state.pcs[pcId]?.seeded;
    state.pcs[pcId] = { seeded: true };
    const live = new Set();

    for (const t of threads) {
      const key = `${pcId}:${t.id}`;
      live.add(key);
      let rec = state.threads[key];
      const wait = t.cls === 'waiting' ? waitKind(t, ext) : null;
      if (!rec || rec.cls !== t.cls) {
        const isNew = !rec;
        if (rec?.cls === 'waiting') {
          addTimeline({ id: `resolved:${key}:${rec.since}`, at: now, pcId, pcName: name, type: 'resolved', severity: 'info', title: `Answered: ${rec.title}`, detail: rec.project, url: rec.url, threadId: t.id });
        }
        rec = { cls: t.cls, since: now, firstSeen: rec?.firstSeen ?? now, alerted: false, reminded: false };
        state.threads[key] = rec;
        touch();
        if (t.cls === 'running' && !first && isNew) {
          addTimeline({ id: `start:${key}:${now}`, at: now, pcId, pcName: name, type: 'started', severity: 'info', title: `Started: ${t.title}`, detail: t.project, url: t.url, threadId: t.id });
        }
      }
      Object.assign(rec, { title: t.title, project: t.project, url: t.url, kind: wait?.kind ?? rec.kind, reqAt: wait?.at ?? rec.reqAt ?? null });

      if (wait) {
        const id = `wait:${key}:${rec.since}`;
        const askedAt = rec.reqAt ?? rec.since;
        if (!seenSet().has(id)) {
          markSeen(id);
          // A request already pending before the monitor knew this PC is shown, not pushed.
          const news = rec.reqAt != null ? rec.reqAt >= state.since : !first;
          rec.alerted = news;
          emit({
            id, pcId, pcName: name, signal: 'input', type: wait.kind, severity: 'warn', threadId: t.id, at: askedAt, covered: pcId === 'local',
            title: `${name}: ${wait.label.toLowerCase()}`, body: [t.project, t.title].filter(Boolean).join(' · '), url: t.url,
          }, out, { alert: news });
        }
        const remindId = `remind:${key}:${rec.since}`;
        if (rec.alerted && now - askedAt >= REMIND_MS && !seenSet().has(remindId)) {
          markSeen(remindId);
          emit({
            id: remindId, pcId, pcName: name, signal: 'input', type: 'reminder', severity: 'warn', threadId: t.id, at: now, covered: pcId === 'local',
            title: `${name}: still waiting for you`, body: `${[t.project, t.title].filter(Boolean).join(' · ')} — ${Math.round((now - askedAt) / 60_000)} min`, url: t.url,
          }, out);
        }
      }
    }

    // Threads that left the list: the wait was answered, or the run ended.
    for (const [key, rec] of Object.entries(state.threads)) {
      if (!key.startsWith(`${pcId}:`) || live.has(key)) continue;
      const threadId = key.slice(pcId.length + 1);
      if (rec.cls === 'waiting') {
        addTimeline({ id: `resolved:${key}:${rec.since}`, at: now, pcId, pcName: name, type: 'resolved', severity: 'info', title: `Answered: ${rec.title}`, detail: rec.project, url: rec.url, threadId });
      } else if (rec.cls === 'running' && !ext?.t3.available) {
        // Without run records we can only say it ended, not how.
        const ranMs = now - rec.firstSeen;
        if (ranMs >= minRunMs) {
          emit({
            id: `gone:${key}:${rec.since}`, pcId, pcName: name, signal: 'done', type: 'finished', severity: 'info', threadId, at: now, covered: pcId === 'local',
            title: `${name}: agent run ended`, body: `${[rec.project, rec.title].filter(Boolean).join(' · ')} (${Math.max(1, Math.round(ranMs / 60_000))}m, outcome unknown)`, url: rec.url,
          }, out);
        }
      }
      delete state.threads[key];
      touch();
    }
  }

  function observeRuns(pc, name, ext, threads, now, out) {
    if (!ext) return;
    for (const r of ext.runs) {
      const endedAt = toMs(r.endedAt);
      if (!endedAt) continue;
      const failed = r.status === 'failed';
      const startedAt = toMs(r.startedAt);
      const ranMs = startedAt ? endedAt - startedAt : null;
      const long = ranMs != null && ranMs >= minRunMs;
      if (!failed && !long) continue; // short successes are noise
      const id = `run:${pc.id}:${r.id}:${failed ? 'failed' : 'completed'}`;
      if (seenSet().has(id)) continue;
      markSeen(id);
      const live = threads?.find((t) => t.id === r.threadId);
      emit({
        id, pcId: String(pc.id), pcName: name, signal: 'done', type: failed ? 'failed' : 'finished', severity: failed ? 'warn' : 'info',
        threadId: r.threadId || null, at: endedAt, covered: String(pc.id) === 'local',
        title: failed ? `${name}: agent run failed` : `${name}: agent finished${ranMs != null ? ` (${Math.max(1, Math.round(ranMs / 60_000))}m)` : ''}`,
        body: [clip(r.project, 60), clip(r.title, 120)].filter(Boolean).join(' · '),
        url: safeUrl(r.url) || live?.url || null,
      }, out, { alert: endedAt >= state.since && now - endedAt < DAY_MS });
    }
  }

  function conditionsFor(pc, name, ext, threads, now) {
    const pcId = String(pc.id);
    const conds = [];
    if (pcId !== 'local' && (pc.status === 'offline' || pc.status === 'stale' || pc.status === 'online')) {
      const down = pc.status !== 'online';
      const seen = toMs(pc.seen);
      conds.push({
        key: `offline:${pcId}`, pcId, pcName: name, signal: 'offline', type: 'offline', severity: 'warn', holdSec: OFFLINE_HOLD_SEC,
        raise: down, clear: !down,
        title: `${name} stopped responding`,
        body: seen ? `Last heard ${Math.max(1, Math.round((now - seen) / 60_000))} min ago` : 'No response since the monitor started',
        recovery: { type: 'online', title: `${name} is back`, body: 'Responding again' },
      });
    }
    if (pc.status !== 'online') return conds;

    for (const t of threads || []) {
      if (t.cls !== 'running') continue;
      const idle = t.updatedAt != null ? now - t.updatedAt : null;
      conds.push({
        key: `stalled:${pcId}:${t.id}`, pcId, pcName: name, signal: 'stalled', type: 'stalled', severity: 'warn', holdSec: 0, absentClears: true,
        raise: idle != null && idle >= stallMs, clear: idle == null || idle < stallMs,
        threadId: t.id, url: t.url, covered: pcId === 'local',
        title: `${name}: agent looks stalled`,
        body: `${[t.project, t.title].filter(Boolean).join(' · ')} — no activity for ${Math.round((idle ?? 0) / 60_000)} min`,
      });
    }

    for (const [signal, read] of Object.entries(READERS)) {
      const r = read(pc);
      if (!r) continue;
      for (const [i, level] of ['warn', 'critical'].entries()) {
        conds.push({
          key: `res:${pcId}:${signal}:${level}`, pcId, pcName: name, signal, type: signal, severity: level === 'critical' ? 'critical' : 'warn',
          holdSec: HOLD[signal][i], raise: r.raise[level], clear: r.clear[level],
          // The host's own rules cover memory use and disk fullness, not stall percentages or temperatures.
          covered: pcId === 'local' && COVERED_ON_LOCAL.has(signal) && (signal !== 'memory' || r.via === 'usage'),
          title: `${name}: ${RESOURCE_COPY[signal][level]}`, body: r.text,
        });
      }
    }
    return conds;
  }

  // --- delivery ---------------------------------------------------------------

  const isUrgent = (a) => a.severity === 'critical' || (a.signal === 'input' && state.settings.bypassInput);

  function suppressionReason(a, now) {
    const { quiet, snoozes } = state.settings;
    const bypass = isUrgent(a) && quiet.bypassCritical !== false;
    const until = Math.max(snoozes[a.category] || 0, snoozes.all || 0, snoozes[`pc:${a.pcId}`] || 0);
    if (until > now) return bypass ? null : 'snoozed';
    return !bypass && inQuietHours(quiet, now) ? 'quiet hours' : null;
  }

  function plan(alerts, now) {
    // One alert per machine and signal per tick: a critical level replaces its own warning.
    const critical = new Set(alerts.filter((a) => a.severity === 'critical').map((a) => `${a.pcId}:${a.signal}`));
    for (const a of alerts) {
      if (a.severity === 'warn' && critical.has(`${a.pcId}:${a.signal}`) && !['input', 'stalled', 'offline'].includes(a.signal)) continue;
      const record = { id: a.id, key: a.key, pcId: a.pcId, pcName: a.pcName, category: a.category, severity: a.severity, title: a.title, body: a.body, url: a.url, at: a.at };
      if (a.covered) {
        record.status = 'covered';
        record.reason = 'Sent by the host notifier';
      } else if (!notify) {
        record.status = 'not-sent';
        record.reason = 'No push channel';
      } else {
        const why = suppressionReason(a, now);
        if (why) { record.status = 'held'; record.reason = why; } else {
          record.status = 'queued';
          state.outbox.push({ ...record, queuedAt: now, urgent: isUrgent(a) });
        }
      }
      state.log.unshift(record);
    }
    if (state.log.length > LOG_MAX) state.log.length = LOG_MAX;
    if (alerts.length) touch();
  }

  function messagesFor(batch) {
    const groups = new Map();
    for (const a of batch) {
      const k = `${a.pcId}|${a.category}`;
      groups.set(k, [...(groups.get(k) || []), a]);
    }
    const messages = [...groups.values()].map((g) => {
      const urgent = g.some((a) => a.urgent);
      if (g.length === 1) return { title: g[0].title, body: g[0].body, tag: g[0].key, url: g[0].url || undefined, urgent, ids: [g[0].id] };
      const urls = [...new Set(g.map((a) => a.url).filter(Boolean))];
      return {
        title: GROUP_COPY[g[0].category](g.length, g[0].pcName),
        body: g.slice(0, 4).map((a) => a.body || a.title).join('\n'),
        tag: `fleet-agents:${g[0].category}:${g[0].pcId}`,
        url: urls.length === 1 && g.every((a) => a.url === urls[0]) ? urls[0] : undefined,
        urgent, ids: g.map((a) => a.id),
      };
    });
    if (messages.length <= MAX_SEPARATE) return messages;
    return [{
      title: `${batch.length} fleet alerts`, body: messages.slice(0, 4).map((m) => m.title).join('\n'),
      tag: `fleet-agents:summary:${batch[0].queuedAt}`, urgent: messages.some((m) => m.urgent), ids: batch.map((a) => a.id),
    }];
  }

  async function flush(now) {
    if (sending || !state.outbox.length) return;
    const due = state.outbox.some((a) => a.urgent) || now - Math.min(...state.outbox.map((a) => a.queuedAt)) >= GROUP_MS;
    if (!due) return;
    sending = true;
    const batch = state.outbox;
    state.outbox = [];
    touch();
    try {
      for (const m of messagesFor(batch)) {
        let status = 'sent';
        try {
          const payload = { title: m.title, body: m.body, tag: m.tag };
          if (m.url) payload.url = m.url;
          await notify(payload);
        } catch (err) {
          status = 'failed';
          console.error(`[fleet agents] push failed: ${err.message}`);
        }
        for (const id of m.ids) {
          const rec = state.log.find((r) => r.id === id);
          if (rec) { rec.status = status; rec.sentAt = now; if (m.ids.length > 1) rec.grouped = m.ids.length; }
        }
      }
    } finally {
      sending = false;
    }
  }

  // --- summaries ---------------------------------------------------------------

  function recentTimeline(since, { excludeLocal = false } = {}) {
    return state.timeline.filter((e) => e.at > since && !(excludeLocal && e.pcId === 'local'));
  }

  function summaryBody(events, view, { excludeLocal = false, held = [] } = {}) {
    const lines = [];
    const by = (types) => events.filter((e) => types.includes(e.type));
    const perPc = (list) => {
      const counts = new Map();
      for (const e of list) counts.set(e.pcName, (counts.get(e.pcName) || 0) + 1);
      return [...counts].map(([n, c]) => `${n} ${c}`).join(', ');
    };
    const finished = by(['finished']);
    const failed = by(['failed']);
    if (finished.length || failed.length) {
      lines.push(`Runs: ${plural(finished.length, 'finished', 'finished')}${failed.length ? `, ${failed.length} failed` : ''} (${perPc([...finished, ...failed])})`);
    }
    const asks = by(['approval', 'question', 'input']);
    if (asks.length) lines.push(`Agents asked for you ${plural(asks.length, 'time')} (${perPc(asks)})`);
    const stalled = by(['stalled']);
    if (stalled.length) lines.push(`Stalled: ${plural(stalled.length, 'agent')} (${perPc(stalled)})`);
    const lost = by(['offline']);
    if (lost.length) lines.push(`Disconnected: ${[...new Set(lost.map((e) => e.pcName))].join(', ')}`);
    const res = by(['memory', 'thermal', 'disk', 'battery']);
    if (res.length) lines.push(`Warnings: ${[...new Set(res.map((e) => `${e.pcName} ${e.type}`))].slice(0, 5).join(', ')}`);
    if (held.length) lines.push(`Held back ${plural(held.length, 'alert')} while you were away`);

    const machines = view.machines.filter((m) => !(excludeLocal && m.local));
    const waiting = view.inbox.filter((i) => !i.stale && ['approval', 'question', 'input'].includes(i.kind) && !(excludeLocal && i.pcId === 'local'));
    if (waiting.length) lines.push(`Waiting for you now: ${plural(waiting.length, 'thread')}`);
    const down = machines.filter((m) => m.status === 'offline' || m.status === 'stale');
    if (down.length) lines.push(`Not responding now: ${down.map((m) => m.name).join(', ')}`);
    return lines;
  }

  function buildSummary(kind, now, view, { since, excludeLocal = false } = {}) {
    const events = recentTimeline(since ?? now - DAY_MS, { excludeLocal }).filter((e) => e.at <= now);
    const held = kind === 'overnight' || kind === 'morning'
      ? state.log.filter((r) => r.status === 'held' && r.at > (since ?? now - DAY_MS) && !(excludeLocal && r.pcId === 'local')) : [];
    const lines = summaryBody(events, view, { excludeLocal, held });
    if (!lines.length) return null;
    return {
      title: kind === 'overnight' ? 'Overnight summary' : 'Fleet morning summary',
      body: lines.join('\n'), tag: `fleet-agents:${kind}`,
    };
  }

  async function summaryTick(now, view) {
    if (!notify) return;
    const { morning, overnight } = state.settings.summaries;
    const quiet = state.settings.quiet;
    if (Math.max(state.settings.snoozes.all || 0, state.settings.snoozes.summary || 0) > now) return;

    const morningTime = morning.enabled ? parseTime(morning.time) : null;
    const wakeTime = overnight.enabled && quiet.enabled ? parseTime(quiet.end) : null;
    const morningAt = morningTime ? dueRun(now, state.summary.morning, morningTime, morning.tz) : null;
    const overnightAt = wakeTime ? dueRun(now, state.summary.overnight, wakeTime, quiet.tz) : null;

    // A morning summary within two hours after waking carries the overnight lines itself.
    const wakeAt = wakeTime ? lastScheduled(now, wakeTime, quiet.tz) : null;
    const nearby = morningTime && wakeAt != null ? lastScheduled(wakeAt + 2 * 3_600_000, morningTime, morning.tz) : null;
    const merged = nearby != null && nearby >= wakeAt;

    const deliver = async (kind, message, handled, at) => {
      for (const k of handled) state.summary[k] = at;
      touch();
      if (!message) return;
      state.summary.last[kind] = { at: now, ...message };
      try { await notify({ title: message.title, body: message.body, tag: message.tag }); } catch (err) { console.error(`[fleet agents] summary failed: ${err.message}`); }
    };

    // With the host's daily digest on, other machines' lines travel inside it at its time.
    const legacy = legacyDigestEnabled();
    if (morningAt != null) {
      const message = legacy ? null : buildSummary('morning', now, view, { since: morningAt - DAY_MS });
      await deliver('morning', message, merged ? ['morning', 'overnight'] : ['morning'], morningAt);
    }
    if (overnightAt != null && !merged) {
      const startAt = lastScheduled(overnightAt - 1, parseTime(quiet.start), quiet.tz) ?? overnightAt - 8 * 3_600_000;
      await deliver('overnight', buildSummary('overnight', now, view, { since: startAt }), ['overnight'], overnightAt);
    }
  }

  // Lines for the host's own daily digest: every machine except the host itself,
  // whose alerts that digest already counts.
  function digestLines(now) {
    if (!lastView) return [];
    return summaryBody(recentTimeline(now - DAY_MS, { excludeLocal: true }), lastView, { excludeLocal: true });
  }

  // --- the public view ---------------------------------------------------------

  function buildView(pcs, now) {
    const acked = state.acked;
    const inbox = [];
    const machines = [];

    for (const pc of pcs) {
      const pcId = String(pc.id);
      const name = pcName(pc);
      const live = pc.status === 'online';
      const local = pcId === 'local';
      const threads = activeThreads(pc);
      const ext = readExt(pc);
      const stale = !live;

      const counts = threads ? {
        running: threads.filter((t) => t.cls === 'running').length,
        waiting: threads.filter((t) => t.cls === 'waiting').length,
        stalled: 0,
      } : null;

      for (const t of threads || []) {
        const rec = state.threads[`${pcId}:${t.id}`];
        if (t.cls === 'waiting') {
          const w = waitKind(t, ext);
          inbox.push({
            id: `wait:${pcId}:${t.id}`, pcId, pcName: name, threadId: t.id, kind: w.kind, title: t.title, project: t.project,
            since: w.at ?? rec?.reqAt ?? rec?.since ?? null, url: t.url, stale, severity: 'warn',
            detail: w.label,
          });
        } else if (t.cls === 'running' && t.updatedAt != null && now - t.updatedAt >= stallMs) {
          if (counts) counts.stalled += 1;
          inbox.push({
            id: `stalled:${pcId}:${t.id}`, pcId, pcName: name, threadId: t.id, kind: 'stalled', title: t.title, project: t.project,
            since: t.updatedAt, url: t.url, stale, severity: 'warn', detail: 'No activity',
          });
        }
      }
      for (const r of ext?.runs || []) {
        const endedAt = toMs(r.endedAt);
        const id = `run:${pcId}:${r.id}:failed`;
        if (r.status !== 'failed' || !endedAt || now - endedAt > DAY_MS || acked[id]) continue;
        inbox.push({
          id, pcId, pcName: name, threadId: r.threadId || null, kind: 'failed', title: clip(r.title || 'Untitled thread', 120),
          project: clip(r.project, 60), since: endedAt, url: safeUrl(r.url) || threads?.find((t) => t.id === r.threadId)?.url || null,
          stale, severity: 'warn', detail: 'Run failed',
        });
      }

      const readings = {};
      for (const [signal, read] of Object.entries(READERS)) {
        const r = live ? read(pc) : null;
        readings[signal] = r ? { state: r.raise.critical ? 'critical' : r.raise.warn ? 'warn' : 'ok', text: r.text } : null;
      }

      machines.push({
        id: pcId, name, local, status: pc.status || 'unknown', platform: clip(pc.platform || ext?.platform, 20) || null,
        seen: toMs(pc.seen), counts, readings,
        signals: availability(pc, { local }),
        battery: pc.battery && Number.isFinite(pc.battery.percent) ? { percent: pc.battery.percent, charging: typeof pc.battery.charging === 'boolean' ? pc.battery.charging : null } : null,
      });
    }

    const rank = { approval: 0, question: 0, input: 0, failed: 1, stalled: 2 };
    inbox.sort((a, b) => (a.stale - b.stale) || (rank[a.kind] - rank[b.kind]) || ((a.since ?? Infinity) - (b.since ?? Infinity)));

    const snoozes = Object.fromEntries(Object.entries(state.settings.snoozes).filter(([, until]) => until > now));
    return {
      v: 1,
      inbox: inbox.slice(0, 80),
      machines,
      timeline: state.timeline.slice(-150).reverse(),
      alerts: state.log.slice(0, 40),
      categories: FLEET_CATEGORIES,
      settings: { ...state.settings, snoozes },
      summaries: state.summary.last,
      stallMin: Math.round(stallMs / 60_000),
    };
  }

  // --- the main entry point ------------------------------------------------------

  async function sample(snapshot, now = Date.now()) {
    await load(now);
    const pcs = (Array.isArray(snapshot?.pcs) ? snapshot.pcs : []).filter((p) => p && typeof p === 'object' && p.id != null && String(p.id) !== '__proto__');
    const conds = [];
    const out = [];
    const unreachable = new Set();

    for (const pc of pcs) {
      const pcId = String(pc.id);
      const name = pcName(pc);
      const ext = readExt(pc);
      const threads = activeThreads(pc);
      if (pc.status !== 'online') unreachable.add(pcId);
      if (pc.status === 'online') {
        if (threads) observeThreads(pc, name, ext, threads, now, out);
        observeRuns(pc, name, ext, threads, now, out);
      }
      conds.push(...conditionsFor(pc, name, ext, threads, now));
    }
    runConditions(conds, now, unreachable, out);
    plan(out, now);
    for (const key of Object.keys(state.acked)) if (now - state.acked[key] > 2 * DAY_MS) delete state.acked[key];
    // Threads of machines that have left the fleet for good.
    for (const [key, rec] of Object.entries(state.threads)) if (now - (rec.firstSeen || 0) > 14 * DAY_MS && !pcs.some((p) => key.startsWith(`${p.id}:`))) delete state.threads[key];

    lastView = buildView(pcs, now);
    // Pushes and the disk write must never hold up the host's polling, so a deferring
    // caller gets the view straight away and delivery finishes in the background.
    const done = (async () => {
      await flush(now);
      await summaryTick(now, lastView);
      await save(now);
    })().catch((err) => console.error(`[fleet agents] delivery failed: ${err.message}`));
    inflight.add(done);
    done.finally(() => inflight.delete(done));
    if (!deferDelivery) await done;
    return lastView;
  }

  // --- admin actions ---------------------------------------------------------------

  const fail = (error) => ({ ok: false, error });
  const WRITE_OPS = new Set(['snooze', 'quiet', 'summaries', 'ack', 'bypass']);

  async function action({ body, role, snapshot, now = Date.now() } = {}) {
    await load(now);
    const op = body?.op;
    if (op === 'state') return { ok: true, canEdit: role === 'admin', settings: state.settings, categories: FLEET_CATEGORIES };
    if (op === 'summary-preview') {
      const pcs = Array.isArray(snapshot?.pcs) ? snapshot.pcs : [];
      const view = buildView(pcs.filter((p) => p && p.id != null), now);
      const message = buildSummary('morning', now, view, { since: now - DAY_MS });
      return { ok: true, summary: message || { title: 'Fleet morning summary', body: 'Nothing happened in the last 24 hours.', tag: 'fleet-agents:morning' } };
    }
    if (!WRITE_OPS.has(op)) return fail('Unknown operation');
    if (role !== 'admin') return fail('Admin access is required to change these settings');

    if (op === 'snooze') {
      const target = String(body.target ?? '');
      const known = target === 'all' || target === 'summary' || CATEGORY_IDS.includes(target) || /^pc:[\w.@:-]{1,80}$/.test(target);
      if (!known) return fail('Unknown snooze target');
      if (body.until === 'off') delete state.settings.snoozes[target];
      else {
        const tz = isValidTimeZone(body.tz) ? body.tz : state.settings.quiet.tz;
        const until = snoozeUntil(body.until, now, tz);
        if (!until) return fail('Choose 1h, 4h or tomorrow');
        state.settings.snoozes[target] = until;
      }
    } else if (op === 'quiet') {
      try { state.settings.quiet = cleanQuietHours({ ...body.quiet, bypassCritical: body.quiet?.bypassCritical !== false }); } catch (err) { return fail(err.message); }
    } else if (op === 'bypass') {
      state.settings.bypassInput = body.bypassInput === true;
    } else if (op === 'summaries') {
      const next = structuredClone(state.settings.summaries);
      const m = body.morning;
      if (m) {
        if (typeof m.enabled === 'boolean') next.morning.enabled = m.enabled;
        if (m.time != null) { if (!parseTime(m.time) || !/^\d{2}:\d{2}$/.test(m.time)) return fail('Morning time must be HH:MM'); next.morning.time = m.time; }
        if (m.tz != null) { if (!validTimeZone(m.tz)) return fail('Unknown time zone'); next.morning.tz = m.tz; }
      }
      if (typeof body.overnight?.enabled === 'boolean') next.overnight.enabled = body.overnight.enabled;
      state.settings.summaries = next;
    } else if (op === 'ack') {
      if (typeof body.id !== 'string' || !/^[\w:.@-]{1,200}$/.test(body.id) || body.id === '__proto__') return fail('Nothing to dismiss');
      state.acked[body.id] = now;
      const keys = Object.keys(state.acked);
      if (keys.length > ACK_MAX) for (const k of keys.sort((a, b) => state.acked[a] - state.acked[b]).slice(0, keys.length - ACK_MAX)) delete state.acked[k];
    }
    touch();
    await save(now, true);
    return { ok: true, settings: state.settings };
  }

  return {
    load, sample, action, settled: async () => { while (inflight.size) await Promise.all([...inflight]); await writing; }, setNotify: (fn) => { notify = typeof fn === 'function' ? fn : null; }, flush: (now = Date.now()) => save(now, true), digestLines,
    // For tests and diagnostics.
    get state() { return state; },
    buildSummary: (kind, now, since) => buildSummary(kind, now, lastView || { machines: [], inbox: [] }, { since }),
  };
}
