#!/usr/bin/env node
// Optional companion for a PC you want to watch from the host dashboard. It runs
// on that PC, connects out to the host over HTTPS (no inbound port), and reports
// every 10 seconds. It survives sleep, Wi-Fi changes and new addresses: requests
// retry with backoff, a wall-clock jump (wake from sleep) triggers an immediate
// report, and the host knows it by its paired id, not its IP.
//
//   node src/transport/companion.js pair --host https://monitor.example --code ABCD-EFGH-JKLM-NPQR [--label "Laptop"]
//   node src/transport/companion.js run [--allow-commands management,health]
//   node src/transport/companion.js status
//   node src/transport/companion.js unpair
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isLoopbackHost } from '../actions/index.js';
import { attachExtensions, createCollectLoop, FLEET_NAMES, loadFleetModules, MAX_EXTENSION_BYTES, toJson, withTimeout } from './extensions.js';

export const VERSION = '1';
const REPORT_MS = 10_000;
const MAX_BACKOFF_MS = 60_000;
const REVOKED_RETRY_MS = 5 * 60_000;
const WAKE_JUMP_MS = 20_000;
const EXECUTE_TIMEOUT_MS = 25_000;
const MAX_RESULT_BYTES = 1024 * 1024;
const NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;

export function defaultConfigDir(env = process.env, platform = process.platform) {
  if (env.APM_COMPANION_DIR) return env.APM_COMPANION_DIR;
  if (platform === 'win32') return path.join(env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'agentpcmonitor-companion');
  if (platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'agentpcmonitor-companion');
  return path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'agentpcmonitor-companion');
}

/** Credentials only travel over HTTPS; plain http is accepted for a host on this same machine. */
export function checkHostUrl(value) {
  let u;
  try { u = new URL(String(value)); } catch { throw new Error('--host must be a URL such as https://monitor.example.com'); }
  if (u.username || u.password) throw new Error('--host must not contain credentials');
  if (u.protocol === 'https:') return u.origin;
  if (u.protocol === 'http:' && isLoopbackHost(u.hostname)) return u.origin;
  throw new Error('The host must use https:// (plain http is only allowed for localhost)');
}

export function parseAllowList(value) {
  const names = String(value || '').split(',').map((s) => s.trim()).filter(Boolean);
  for (const n of names) if (!NAME_RE.test(n)) throw new Error(`Invalid command module name "${n}"`);
  return [...new Set(names)];
}

export function readConfig(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'companion.json'), 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new Error(`Could not read ${path.join(dir, 'companion.json')}: ${err.message}`);
  }
}

export function writeConfig(dir, config) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'companion.json');
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(config, null, 2), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
  try { fs.chmodSync(file, 0o600); } catch { /* Windows */ }
}

/** The stable id survives re-pairing and unpairing, so the host keeps one row per PC. */
export function stableId(dir) {
  const file = path.join(dir, 'id');
  try {
    const id = fs.readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f-]{36}$/.test(id)) return id;
  } catch { /* first run */ }
  const id = crypto.randomUUID();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, id, { mode: 0o600 });
  return id;
}

async function request(config, method, pathname, body, { signal, fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${config.host}${pathname}`, {
    method,
    signal,
    redirect: 'error',
    headers: {
      Authorization: `Bearer ${config.token}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Host answered ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

export async function pair({ dir, host, code, label, fetchImpl = fetch }) {
  const origin = checkHostUrl(host);
  if (!code) throw new Error('--code is required (create one on the host: node src/transport/cli.js pair)');
  const id = stableId(dir);
  const res = await fetchImpl(`${origin}/api/companion/pair`, {
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, id, label, hostname: os.hostname() }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Host answered ${res.status}`);
  const previous = readConfig(dir) || {};
  writeConfig(dir, { host: origin, id, token: data.token, label: data.label, pairedAt: Date.now(), allowCommands: previous.allowCommands || [] });
  return { id, pcId: data.pcId, label: data.label, host: origin };
}

/**
 * The companion loop. Everything is injectable so tests can drive it quickly.
 * Returns { stop, reportNow, done }.
 */
export async function runCompanion({
  config,
  probe,
  allowCommands = [],
  fleetDir,
  fetchImpl = fetch,
  log = console.log,
  reportMs = REPORT_MS,
  wakeCheckMs = 5_000,
  now = Date.now,
}) {
  const { modules } = await loadFleetModules({ dir: fleetDir, log: (m) => log(m) });
  const executable = allowCommands.filter((n) => FLEET_NAMES.includes(n) && typeof modules.get(n)?.execute === 'function');
  for (const n of allowCommands) if (!executable.includes(n)) log(`[companion] commands for "${n}" requested but no execute() is available; ignoring`);

  let lastPc = null;
  const collectLoop = createCollectLoop(modules, { getPc: () => lastPc, now, log });
  let stopped = false;
  let pollAbort = null;
  let wakeCtl = new AbortController();
  let sentExtensions = null; // JSON of the extensions the host last acknowledged
  let failures = 0;
  let revokedLogged = false;
  let lastTick = now();
  let primed = false;

  // Every wait ends early on wake from sleep, reportNow() or stop().
  const sleep = (ms) => new Promise((resolve) => {
    const { signal } = wakeCtl;
    const done = () => {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const t = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });
  function wakeAll() {
    const ctl = wakeCtl;
    wakeCtl = new AbortController();
    ctl.abort();
  }
  const backoff = () => Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.min(failures, 6)) * (0.75 + Math.random() * 0.5);

  async function reportOnce() {
    const pc = await probe();
    lastPc = pc;
    if (collectLoop.hasCollectors && !primed) {
      primed = true; // first report waits for collectors once; later ones use the cache
      await collectLoop.runOnce();
    }
    const ext = attachExtensions({}, collectLoop.values()).extensions || {};
    const extJson = JSON.stringify(ext);
    const body = { pc, commands: executable, version: VERSION };
    if (extJson !== sentExtensions) body.extensions = ext;
    const ack = await request(config, 'POST', '/api/companion/report', body, { fetchImpl, signal: AbortSignal.timeout(15_000) });
    sentExtensions = ack.needExtensions ? null : extJson;
    return ack;
  }

  async function reportLoop() {
    while (!stopped) {
      let wait = reportMs;
      try {
        await reportOnce();
        if (failures || revokedLogged) log('[companion] connected to host');
        failures = 0;
        revokedLogged = false;
      } catch (err) {
        if (err.status === 401 || err.status === 403) {
          if (!revokedLogged) log(`[companion] host refused this companion (${err.message}). Pair again with a new code.`);
          revokedLogged = true;
          wait = REVOKED_RETRY_MS;
        } else {
          failures += 1;
          if (failures === 1 || failures % 10 === 0) log(`[companion] report failed (${err.message}); retrying`);
          wait = backoff();
        }
      }
      if (stopped) break;
      await sleep(wait);
    }
  }

  const reportNow = wakeAll;

  async function execute(cmd) {
    const mod = modules.get(cmd.name);
    if (!executable.includes(cmd.name) || !mod) return { id: cmd.id, ok: false, error: 'Commands for this module are not enabled on this PC' };
    try {
      const result = toJson(await withTimeout(mod.execute({ payload: cmd.payload, now: now() }), EXECUTE_TIMEOUT_MS, `${cmd.name}.execute`), MAX_RESULT_BYTES);
      log(`[companion] ran ${cmd.name} command ${cmd.id}`);
      return { id: cmd.id, ok: true, result: result ?? null };
    } catch (err) {
      log(`[companion] ${cmd.name} command ${cmd.id} failed: ${err.message}`);
      return { id: cmd.id, ok: false, error: String(err.message || err).slice(0, 300) };
    }
  }

  async function commandLoop() {
    if (!executable.length) return; // never poll for commands nobody allowed
    while (!stopped) {
      pollAbort = new AbortController();
      try {
        const { commands = [] } = await request(config, 'GET', '/api/companion/commands', undefined, {
          fetchImpl, signal: AbortSignal.any([pollAbort.signal, AbortSignal.timeout(35_000)]),
        });
        for (const cmd of commands) {
          const out = await execute(cmd);
          await request(config, 'POST', '/api/companion/result', out, { fetchImpl, signal: AbortSignal.timeout(15_000) }).catch((err) => log(`[companion] could not return result: ${err.message}`));
        }
      } catch (err) {
        if (stopped) break;
        await sleep(err.status === 401 || err.status === 403 ? REVOKED_RETRY_MS : backoff());
      }
    }
  }

  // Wake detection: timers stall during sleep, so a big gap means we just woke up.
  const wakeTimer = setInterval(() => {
    const t = now();
    if (t - lastTick > Math.max(WAKE_JUMP_MS, wakeCheckMs * 4)) {
      log('[companion] woke up; reconnecting');
      failures = 0;
      pollAbort?.abort();
      wakeAll();
    }
    lastTick = t;
  }, wakeCheckMs);
  wakeTimer.unref?.();

  collectLoop.start();
  const done = Promise.all([reportLoop(), commandLoop()]);
  return {
    done,
    reportNow,
    stop() {
      stopped = true;
      clearInterval(wakeTimer);
      collectLoop.stop();
      pollAbort?.abort();
      wakeAll();
      return done;
    },
  };
}

/* ---------- CLI ---------- */

function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      out[k] = v ?? (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true);
    } else out._.push(a);
  }
  return out;
}

async function main(argv) {
  const opts = args(argv);
  const dir = opts.dir || defaultConfigDir();
  const cmd = opts._[0];
  if (cmd === 'pair') {
    const r = await pair({ dir, host: opts.host, code: opts.code, label: typeof opts.label === 'string' ? opts.label : undefined });
    console.log(`Paired with ${r.host} as "${r.label}" (${r.pcId}). Start it with: node src/transport/companion.js run`);
    return;
  }
  if (cmd === 'status') {
    const c = readConfig(dir);
    if (!c) return console.log(`Not paired (config dir ${dir})`);
    console.log(JSON.stringify({ host: c.host, id: c.id, pcId: `c-${c.id}`, label: c.label, pairedAt: new Date(c.pairedAt).toISOString(), allowCommands: c.allowCommands || [], configDir: dir }, null, 2));
    return;
  }
  if (cmd === 'unpair') {
    try { fs.rmSync(path.join(dir, 'companion.json')); } catch { /* already gone */ }
    console.log('Removed the local pairing. Also revoke it on the host (Access page or cli.js companions revoke).');
    return;
  }
  if (cmd === 'run') {
    const config = readConfig(dir);
    if (!config?.token) throw new Error(`Not paired. Run: node src/transport/companion.js pair --host https://… --code …`);
    config.host = checkHostUrl(config.host);
    const allow = parseAllowList(opts['allow-commands'] ?? process.env.APM_COMPANION_COMMANDS ?? (config.allowCommands || []).join(','));
    const { probe } = await import('../collectors/pcProbe.js');
    const extDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fleet');
    const runner = await runCompanion({ config, probe, allowCommands: allow, fleetDir: extDir });
    console.log(`[companion] reporting to ${config.host} as c-${config.id}${allow.length ? `; commands allowed: ${allow.join(', ')}` : '; commands off'}`);
    const stop = () => runner.stop().finally(() => process.exit(0));
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    await runner.done;
    return;
  }
  console.log(`Usage:
  node src/transport/companion.js pair --host https://HOST --code CODE [--label NAME]
  node src/transport/companion.js run [--allow-commands NAME,...]
  node src/transport/companion.js status
  node src/transport/companion.js unpair
Options: --dir DIR (or APM_COMPANION_DIR) for the config folder. Budget per module: ${MAX_EXTENSION_BYTES / 1024} KiB.`);
  if (cmd) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
