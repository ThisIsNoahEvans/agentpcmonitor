// Turns snapshots into alerts: debounces conditions, de-duplicates events and
// remembers both across restarts so a service restart does not re-notify.
import { evaluateConditions, runnerEvents } from './rules.js';

const FORGET_UNSEEN_MS = 10 * 60 * 1000;
const MAX_SEEN = 500;

export function createEngine(saved, { now = Date.now() } = {}) {
  const state = {
    // Events older than this are history, not news.
    since: new Date(now).toISOString(),
    active: {},
    seen: [],
    restarts: {},
    bootId: null,
    dockerSeen: false,
    ...saved,
  };
  const pending = new Map(); // key -> first time the condition was raised
  let dirty = !saved;

  function evaluate(snapshot, agentEvents = [], { now = Date.now(), bootId = null } = {}) {
    const alerts = [];
    const emit = (a) => alerts.push({
      category: a.category, title: a.title, body: a.body, urgent: Boolean(a.urgent), key: a.key || a.id, at: now,
    });

    if (bootId && state.bootId !== bootId) {
      if (state.bootId) emit({ key: 'reboot', category: 'system', title: 'PC restarted', body: 'The monitor is running again after a reboot' });
      state.bootId = bootId;
      dirty = true;
    }
    if (snapshot.docker?.available && !state.dockerSeen) {
      state.dockerSeen = true;
      dirty = true;
    }

    for (const c of evaluateConditions(snapshot, { now, dockerSeen: state.dockerSeen })) {
      const active = state.active[c.key];
      if (active) {
        active.seenAt = now;
        if (c.clear) {
          delete state.active[c.key];
          dirty = true;
          if (c.recovery) emit({ ...c.recovery, key: c.key, category: c.category });
        }
      } else if (c.raise) {
        if (!pending.has(c.key)) pending.set(c.key, now);
        if (now - pending.get(c.key) >= c.holdSec * 1000) {
          pending.delete(c.key);
          state.active[c.key] = c.absentClears ? { seenAt: now, absentClears: true } : { seenAt: now };
          dirty = true;
          emit(c);
        }
      } else {
        pending.delete(c.key);
      }
    }
    // Things that vanished, such as a removed container. Some conditions are only
    // reported while true, so their absence is the recovery.
    for (const [key, active] of Object.entries(state.active)) {
      if (active.absentClears ? active.seenAt !== now : now - active.seenAt > FORGET_UNSEEN_MS) {
        delete state.active[key];
        dirty = true;
      }
    }

    for (const r of snapshot.runners?.runners || []) {
      const count = r.service.nRestarts;
      const before = state.restarts[r.name];
      if (before === count) continue;
      if (before != null && count > before) {
        emit({ key: `restart:${r.name}`, category: 'runners', title: `Runner ${r.name} restarted`, body: `${count} restarts since boot` });
      }
      state.restarts[r.name] = count;
      dirty = true;
    }

    const seen = new Set(state.seen);
    for (const e of [...runnerEvents(snapshot), ...agentEvents]) {
      if (seen.has(e.id)) continue;
      // A pending request is still news however old it is.
      if (!e.pending && Date.parse(e.at) < Date.parse(state.since)) continue;
      seen.add(e.id);
      state.seen.push(e.id);
      dirty = true;
      emit(e);
    }
    if (state.seen.length > MAX_SEEN) state.seen.splice(0, state.seen.length - MAX_SEEN);

    return alerts;
  }

  return {
    evaluate,
    state,
    // Runs older than a day cannot be news; this keeps the query small.
    eventsSince: (now = Date.now()) => new Date(Math.max(Date.parse(state.since), now - 86_400_000)).toISOString(),
    takeDirty() {
      const was = dirty;
      dirty = false;
      return was;
    },
  };
}
