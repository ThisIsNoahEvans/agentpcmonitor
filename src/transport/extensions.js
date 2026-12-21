// Optional fleet feature modules (src/fleet/NAME.js). Each may export:
//   collect({ pc, now })                         -> JSON, run on host and companions, cached off the hot poll
//   sample({ snapshot, now, dataDir, notify })   -> JSON, host only, becomes snapshot.fleet[NAME]
//   action({ body, role, send, now, snapshot })  -> JSON, host only, POST /api/fleet/NAME
//   execute({ payload, now })                    -> JSON, companion only, run for send(pcId, payload)
// A missing file is skipped; a module that fails to load is reported, not hidden.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const FLEET_NAMES = ['history', 'agents', 'analytics', 'health', 'management'];
export const DEFAULT_FLEET_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fleet');
// Budgets (JSON bytes): collect() and sample() output per module. Keep summaries in
// these and serve detail on demand through action().
export const MAX_EXTENSION_BYTES = 512 * 1024;
export const MAX_SAMPLE_BYTES = 512 * 1024;
export const COLLECT_INTERVAL_MS = 30_000;
export const COLLECT_TIMEOUT_MS = 10_000;
export const SAMPLE_TIMEOUT_MS = 1_500;

export function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
      timer.unref?.();
    }),
  ]);
}

/** Plain JSON copy (drops functions, undefined, cycles fail) within a size budget. */
export function toJson(value, maxBytes = MAX_EXTENSION_BYTES) {
  if (value === undefined) return undefined;
  const text = JSON.stringify(value);
  if (text === undefined) return undefined;
  if (Buffer.byteLength(text) > maxBytes) throw new Error(`result is larger than ${maxBytes} bytes`);
  return JSON.parse(text);
}

export async function loadFleetModules({ dir = DEFAULT_FLEET_DIR, names = FLEET_NAMES, log = console.error } = {}) {
  const modules = new Map();
  const errors = {};
  for (const name of names) {
    const file = path.join(dir, `${name}.js`);
    if (!fs.existsSync(file)) continue; // absent is the only silent case
    try {
      modules.set(name, await import(pathToFileURL(file).href));
    } catch (err) {
      errors[name] = `failed to load: ${err.message}`;
      log(`[fleet] ${name}.js failed to load: ${err.stack || err.message}`);
    }
  }
  return { modules, errors };
}

/**
 * Runs collect() for every module in the background, so a slow collector never
 * delays the poll. getPc() supplies the latest bare pc (without extensions).
 */
export function createCollectLoop(modules, { getPc, intervalMs = COLLECT_INTERVAL_MS, timeoutMs = COLLECT_TIMEOUT_MS, now = Date.now, log = console.error } = {}) {
  const values = {};
  const failing = new Set();
  const collectors = [...modules].filter(([, m]) => typeof m.collect === 'function');
  let timer = null;
  let running = null;

  async function runOnce() {
    if (running) return running;
    running = (async () => {
      const pc = getPc();
      if (!pc) return;
      await Promise.all(collectors.map(async ([name, m]) => {
        try {
          const value = toJson(await withTimeout(m.collect({ pc: structuredClone(pc), now: now() }), timeoutMs, `${name}.collect`));
          if (value === undefined) delete values[name];
          else values[name] = value;
          if (failing.delete(name)) log(`[fleet] ${name}.collect recovered`);
        } catch (err) {
          if (!failing.has(name)) log(`[fleet] ${name}.collect failed: ${err.message}`);
          failing.add(name);
          // Keep the last good value: missing stays distinct from failed-once.
        }
      }));
    })().finally(() => { running = null; });
    return running;
  }

  return {
    hasCollectors: collectors.length > 0,
    values: () => ({ ...values }),
    runOnce,
    start() {
      if (!collectors.length || timer) return;
      const tick = () => { runOnce().catch(() => {}); };
      timer = setInterval(tick, intervalMs);
      timer.unref?.();
      setTimeout(tick, 0).unref?.();
    },
    stop() { clearInterval(timer); timer = null; },
  };
}

/** Attach cached collect() output to a pc entry; absent modules leave no key. */
export function attachExtensions(pc, values) {
  if (!pc || !values || !Object.keys(values).length) return pc;
  return { ...pc, extensions: { ...(pc.extensions || {}), ...values } };
}

/** Host-side sample() calls, after snapshot.pcs is populated. Returns the snapshot.fleet object. */
export function createSampler(modules, { dataDirFor, notifyFor, timeoutMs = SAMPLE_TIMEOUT_MS, log = console.error, loadErrors = {} } = {}) {
  const last = {};
  const failing = new Set();
  const samplers = [...modules].filter(([, m]) => typeof m.sample === 'function');
  const inFlight = new Map();

  async function sample(snapshot, now = Date.now()) {
    const fleet = {};
    for (const [name, error] of Object.entries(loadErrors)) fleet[name] = { error };
    await Promise.all(samplers.map(async ([name, m]) => {
      // A slow sample() keeps running in the background but never stacks or blocks the tick.
      if (!inFlight.has(name)) {
        const run = Promise.resolve()
          .then(() => m.sample({ snapshot, now, dataDir: dataDirFor(name), notify: notifyFor(name) }))
          .then((v) => {
            last[name] = toJson(v, MAX_SAMPLE_BYTES);
            if (failing.delete(name)) log(`[fleet] ${name}.sample recovered`);
          })
          .catch((err) => {
            if (!failing.has(name)) log(`[fleet] ${name}.sample failed: ${err.message}`);
            failing.add(name);
          })
          .finally(() => inFlight.delete(name));
        inFlight.set(name, run);
      }
      await withTimeout(inFlight.get(name), timeoutMs, `${name}.sample`).catch(() => {});
    }));
    for (const [name] of samplers) if (last[name] !== undefined) fleet[name] = last[name];
    return fleet;
  }

  return { sample, hasSamplers: samplers.length > 0 };
}
