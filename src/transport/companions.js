// Host side of the optional companion runtime. Companions connect out to the host
// over HTTPS, so they keep working when a laptop sleeps, changes network or gets
// a new address: identity is the paired id and secret, never the IP. Reports are
// turned into snapshot.pcs entries with stable ids ("c-<uuid>"), and commands
// from fleet modules are queued for the companion's long poll.
import crypto from 'node:crypto';

export const ONLINE_MS = 30_000;
export const STALE_MS = 120_000;
export const COMMAND_TIMEOUT_MS = 30_000;
// A full report carries the pc plus every module's collect() output (5 x 512 KiB);
// companions resend extensions only when they change.
export const MAX_REPORT_BYTES = 4 * 1024 * 1024;
export const MAX_RESULT_BYTES = 1024 * 1024;
export const MAX_COMMAND_BYTES = 64 * 1024;
const MAX_QUEUE = 20;
const RESERVED = new Set(['id', 'status', 'seen', 'transport', 'label', 'companion', 'extensions', 'commands']);
const NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;

export const companionPcId = (id) => `c-${id}`;
const hostKey = (h) => String(h || '').trim().toLowerCase().split('.')[0];

export function statusFor(seen, now) {
  if (!seen) return 'connecting';
  const age = now - seen;
  if (age <= ONLINE_MS) return 'online';
  return age <= STALE_MS ? 'stale' : 'offline';
}

function jsonSize(value) {
  try { return Buffer.byteLength(JSON.stringify(value) ?? ''); } catch { return Infinity; }
}

/** Keep the report's own fields but never let it choose its id, status or freshness. */
export function cleanReport(body) {
  const pc = body?.pc;
  if (!pc || typeof pc !== 'object' || Array.isArray(pc)) throw new Error('Report needs a pc object');
  if (typeof pc.hostname !== 'string' || !pc.hostname || pc.hostname.length > 255) throw new Error('Report needs a hostname');
  const clean = {};
  for (const [k, v] of Object.entries(pc)) if (!RESERVED.has(k)) clean[k] = v;
  // Absent extensions mean "unchanged since my last report"; {} clears them.
  let extensions;
  if (body.extensions && typeof body.extensions === 'object' && !Array.isArray(body.extensions)) {
    extensions = {};
    for (const [name, value] of Object.entries(body.extensions)) if (NAME_RE.test(name)) extensions[name] = value;
  }
  const commands = Array.isArray(body.commands) ? body.commands.filter((n) => typeof n === 'string' && NAME_RE.test(n)).slice(0, 16) : [];
  return { pc: clean, extensions, commands, version: typeof body.version === 'string' ? body.version.slice(0, 40) : null };
}

/**
 * listPaired() -> [{ id, label }] from the auth store, read on every call so a
 * revoked companion disappears (and its queued commands fail) at once.
 */
export function createCompanionHub({ listPaired, now = Date.now, audit = () => {} }) {
  const state = new Map(); // id -> { seen, pc, extensions, commands, queue, waiter, pending }

  function entry(id) {
    let s = state.get(id);
    if (!s) {
      s = { seen: 0, pc: null, extensions: {}, commands: [], queue: [], waiter: null, pending: new Map(), version: null };
      state.set(id, s);
    }
    return s;
  }

  function prune() {
    const paired = new Set(listPaired().map((c) => c.id));
    for (const [id, s] of state) {
      if (paired.has(id)) continue;
      for (const p of s.pending.values()) p.fail(new Error('Companion was revoked'));
      s.waiter?.resolve([]);
      state.delete(id);
    }
    return paired;
  }

  /** Returns { needExtensions } so a companion resends them after a host restart. */
  function report(id, body) {
    const clean = cleanReport(body);
    const s = entry(id);
    Object.assign(s, { seen: now(), pc: clean.pc, commands: clean.commands, version: clean.version });
    if (clean.extensions) {
      s.extensions = clean.extensions;
      s.hasExtensions = true;
    }
    return { needExtensions: !s.hasExtensions };
  }

  function pcs(at = now()) {
    prune();
    return listPaired().map(({ id, label }) => {
      const s = state.get(id);
      const pc = { hostname: label, ...(s?.pc || {}), id: companionPcId(id), label, status: statusFor(s?.seen, at), transport: 'companion' };
      if (s?.seen) pc.seen = s.seen;
      if (s && Object.keys(s.extensions).length) pc.extensions = { ...s.extensions };
      if (s?.commands.length) pc.commands = [...s.commands];
      return pc;
    });
  }

  /**
   * Add companion PCs after the SSH fleet. A companion that is not online falls
   * back to an online SSH peer with the same hostname, keeping its stable id; a
   * peer that duplicates a companion is not listed twice.
   */
  function merge(fleetPcs, at = now()) {
    const out = [...(fleetPcs || [])];
    const companions = pcs(at);
    const merged = companions.map((c) => {
      const idx = out.findIndex((p) => String(p.id).startsWith('peer-') && hostKey(p.hostname) && hostKey(p.hostname) === hostKey(c.hostname));
      if (idx < 0) return c;
      const [peer] = out.splice(idx, 1);
      if (c.status === 'online' || peer.status !== 'online') return c;
      return { ...peer, id: c.id, label: c.label, transport: 'ssh', companion: { status: c.status, ...(c.seen ? { seen: c.seen } : {}) } };
    });
    return [...out, ...merged];
  }

  function waitForCommands(id, timeoutMs = 25_000) {
    const s = entry(id);
    s.waiter?.resolve([]); // only the newest poll per companion waits
    if (s.queue.length) return Promise.resolve(s.queue.splice(0));
    return new Promise((resolve) => {
      const timer = setTimeout(() => done([]), timeoutMs);
      timer.unref?.();
      const waiter = { resolve: (cmds) => done(cmds) };
      function done(cmds) {
        clearTimeout(timer);
        if (s.waiter === waiter) s.waiter = null;
        resolve(cmds);
      }
      s.waiter = waiter;
    });
  }

  function cancelWait(id) {
    state.get(id)?.waiter?.resolve([]);
  }

  /** Queue a command for a paired, online companion that advertised this module name. */
  function send(pcId, name, payload, { timeoutMs = COMMAND_TIMEOUT_MS, actor = null } = {}) {
    const id = String(pcId || '').startsWith('c-') ? String(pcId).slice(2) : null;
    const paired = prune();
    const fail = (error) => {
      audit({ event: 'command', pcId, name, actor, ok: false, error });
      return Promise.reject(new Error(error));
    };
    if (!id || !paired.has(id)) return fail('Not a paired companion');
    const s = state.get(id);
    if (!s || statusFor(s.seen, now()) !== 'online') return fail('Companion is not online');
    if (!s.commands.includes(name)) return fail(`Commands for ${name} are not enabled on that PC`);
    if (jsonSize(payload) > MAX_COMMAND_BYTES) return fail('Command payload too large');
    if (s.queue.length + s.pending.size >= MAX_QUEUE) return fail('Too many commands waiting');
    const cmd = { id: crypto.randomUUID(), name, payload: payload ?? null, issuedAt: now() };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => settle(new Error('Companion did not answer in time')), timeoutMs);
      timer.unref?.();
      function settle(err, value) {
        clearTimeout(timer);
        if (!s.pending.has(cmd.id)) return;
        s.pending.delete(cmd.id);
        s.queue = s.queue.filter((c) => c.id !== cmd.id);
        audit({ event: 'command', pcId, name, actor, cmdId: cmd.id, ok: !err, error: err?.message || null });
        if (err) reject(err);
        else resolve(value);
      }
      s.pending.set(cmd.id, { ok: (v) => settle(null, v), fail: (e) => settle(e) });
      s.queue.push(cmd);
      s.waiter?.resolve(s.queue.splice(0));
    });
  }

  function result(id, body) {
    const p = state.get(id)?.pending.get(String(body?.id || ''));
    if (!p) return false;
    if (body.ok) p.ok(body.result ?? null);
    else p.fail(new Error(typeof body.error === 'string' ? body.error.slice(0, 300) : 'Command failed'));
    return true;
  }

  function summary(at = now()) {
    return pcs(at).map(({ id, label, hostname, status, seen, commands }) => ({
      id, label, hostname, status, seen: seen ?? null, commands: commands || [], version: state.get(id.slice(2))?.version ?? null,
    }));
  }

  function close() {
    for (const s of state.values()) {
      s.waiter?.resolve([]);
      for (const p of s.pending.values()) p.fail(new Error('Host is shutting down'));
    }
  }

  return { report, pcs, merge, waitForCommands, cancelWait, send, result, summary, close };
}
