// Machine-level actions (kill process, restart runner, cleanup, prune Docker cache).
// Destructive and unauthenticated, so everything is refused unless explicitly enabled,
// and every attempt (including refusals) is written to an audit log.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const ACTION_TYPES = ['kill-process', 'restart-runner', 'run-cleanup', 'prune-docker-cache'];
const RUNNER_UNIT_RE = /^[A-Za-z0-9@._-]+\.service$/;
const DRY_RUN_VALID_MS = 10 * 60_000;
const KILL_GRACE_MS = 5_000;

export function isLoopbackHost(host) {
  const h = String(host || '').replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h);
}

export function isLoopbackAddress(addr) {
  const a = String(addr || '').replace(/^::ffff:/, '');
  return a === '::1' || /^127\.\d+\.\d+\.\d+$/.test(a);
}

/** Resolve whether actions may run. Returns { enabled, reason }. */
export function resolveActionsConfig(env = process.env, host = '127.0.0.1') {
  if (env.APM_ENABLE_ACTIONS !== '1') return { enabled: false, reason: 'disabled' };
  if (!isLoopbackHost(host) && env.APM_ACTIONS_ALLOW_REMOTE !== '1') {
    return { enabled: false, reason: 'non-loopback host requires APM_ACTIONS_ALLOW_REMOTE=1' };
  }
  return { enabled: true, reason: null };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * deps (all injectable for tests):
 *   env, host, dataDir
 *   listProcesses() -> [{pid, comm}]   allowlist source (dashboard top processes)
 *   protectedPids() -> Promise<number[]> extra PIDs never to kill (e.g. T3 service main PID)
 *   procInfo(pid) -> {comm, uid, startTime} | null
 *   uid, selfPid, parentPid
 *   signal(pid, sig), isAlive(pid)
 *   listRunnerUnits() -> Promise<string[]>, restartUnit(unit)
 *   runCleanup(dry), pruneDocker()
 *   now()
 */
export function createActions(deps) {
  const env = deps.env || process.env;
  const config = resolveActionsConfig(env, deps.host);
  const now = deps.now || Date.now;
  const token = crypto.randomBytes(24).toString('hex');
  const auditFile = deps.dataDir ? path.join(deps.dataDir, 'actions-audit.log') : null;
  let lastCleanupDryRun = 0;

  async function audit(entry) {
    if (!auditFile) return;
    try {
      await fs.mkdir(deps.dataDir, { recursive: true, mode: 0o700 });
      await fs.appendFile(auditFile, `${JSON.stringify({ ts: new Date(now()).toISOString(), ...entry })}\n`, { mode: 0o600 });
    } catch {}
  }

  // Loopback-only mode also pins the Host header to a loopback name (defeats DNS rebinding).
  function hostAllowed(host) {
    if (env.APM_ACTIONS_ALLOW_REMOTE === '1') return true;
    return isLoopbackHost(String(host || '').replace(/:\d+$/, ''));
  }

  function checkRequest({ headers = {} }) {
    if (!config.enabled) return [404, 'Actions are disabled'];
    if (!hostAllowed(headers.host)) return [403, 'Host not allowed'];
    // Browsers always send Origin on POST; it must match Host (same-origin, defeats CSRF and DNS rebinding).
    const origin = headers.origin;
    if (!origin || !headers.host) return [403, 'Same-origin request required'];
    let originHost;
    try {
      originHost = new URL(origin).host;
    } catch {
      return [403, 'Same-origin request required'];
    }
    if (originHost !== headers.host) return [403, 'Cross-origin request refused'];
    const sent = Buffer.from(String(headers['x-apm-action-token'] || ''));
    const want = Buffer.from(token);
    if (sent.length !== want.length || !crypto.timingSafeEqual(sent, want)) return [403, 'Invalid action token'];
    if (!/^application\/json/i.test(headers['content-type'] || '')) return [415, 'JSON body required'];
    if (!isLoopbackHost(deps.host) && env.APM_ACTIONS_ALLOW_REMOTE !== '1') return [403, 'Remote actions not allowed'];
    return null;
  }

  async function killProcess(body, dry) {
    const pid = body.pid;
    if (!Number.isInteger(pid) || pid <= 1) return [400, 'Invalid PID'];
    if (pid === deps.selfPid || pid === deps.parentPid) return [403, 'Refusing to signal the monitor itself'];
    const prot = await deps.protectedPids();
    if (prot.includes(pid)) return [403, 'Protected process'];
    const listed = deps.listProcesses().find((p) => p.pid === pid);
    if (!listed) return [403, 'PID is not in the dashboard process list'];
    const info = deps.procInfo(pid);
    if (!info) return [404, 'Process not found'];
    if (info.uid !== deps.uid) return [403, 'Process belongs to another user'];
    if (typeof body.comm !== 'string' || body.comm !== info.comm) return [409, 'Process changed; refresh and retry'];
    if (dry) return [200, null, { dryRun: true, pid, comm: info.comm }];
    deps.signal(pid, 'SIGTERM');
    const deadline = now() + KILL_GRACE_MS;
    while (deps.isAlive(pid) && now() < deadline) await sleep(deps.pollMs ?? 200);
    let outcome = 'terminated';
    if (deps.isAlive(pid)) {
      deps.signal(pid, 'SIGKILL');
      outcome = 'killed';
    }
    return [200, null, { pid, comm: info.comm, outcome }];
  }

  async function restartRunner(body, dry) {
    const unit = body.unit;
    if (typeof unit !== 'string' || !RUNNER_UNIT_RE.test(unit)) return [400, 'Invalid unit'];
    const units = await deps.listRunnerUnits();
    if (!units.includes(unit)) return [403, 'Unit is not a discovered runner'];
    if (dry) return [200, null, { dryRun: true, unit }];
    await deps.restartUnit(unit);
    return [200, null, { unit, outcome: 'restarted' }];
  }

  async function runCleanup(body, dry) {
    if (dry) {
      const result = await deps.runCleanup(true);
      lastCleanupDryRun = now();
      return [200, null, { dryRun: true, result }];
    }
    if (!lastCleanupDryRun || now() - lastCleanupDryRun > DRY_RUN_VALID_MS) {
      return [409, 'Run a dry-run preview first'];
    }
    const result = await deps.runCleanup(false);
    return [200, null, { result }];
  }

  async function pruneDocker(body, dry) {
    if (dry) return [200, null, { dryRun: true, command: 'docker builder prune --force' }];
    const out = await deps.pruneDocker();
    return [200, null, { outcome: 'pruned', output: String(out || '').slice(-500) }];
  }

  const handlers = {
    'kill-process': killProcess,
    'restart-runner': restartRunner,
    'run-cleanup': runCleanup,
    'prune-docker-cache': pruneDocker,
  };

  function auditTarget(type, body) {
    if (type === 'kill-process') return { pid: Number.isInteger(body.pid) ? body.pid : null, comm: typeof body.comm === 'string' ? body.comm.slice(0, 40) : null };
    if (type === 'restart-runner') return { unit: typeof body.unit === 'string' ? body.unit.slice(0, 80) : null };
    return {};
  }

  return {
    enabled: config.enabled,
    reason: config.reason,
    token,

    /** Public state for the UI (the token is only served same-origin; no CORS headers are sent). */
    describe(req = {}) {
      const on = config.enabled && hostAllowed(req.headers?.host);
      return { enabled: on, reason: on ? null : config.reason || 'host not allowed', actions: on ? ACTION_TYPES : [], token: on ? token : null };
    },

    /** Handle POST /api/actions/<type>. Returns [status, body]. */
    async handle(type, body, req) {
      const bad = checkRequest(req);
      if (bad) {
        if (config.enabled) await audit({ action: type, result: 'refused', reason: bad[1], client: isLoopbackAddress(req.remoteAddress) ? 'loopback' : 'remote' });
        return [bad[0], { ok: false, error: bad[1] }];
      }
      const handler = handlers[type];
      const client = isLoopbackAddress(req.remoteAddress) ? 'loopback' : 'remote';
      if (!handler) {
        await audit({ action: String(type).slice(0, 40), result: 'refused', reason: 'unknown action', client });
        return [404, { ok: false, error: 'Unknown action' }];
      }
      const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
      const dry = b.dry === true;
      const target = auditTarget(type, b);
      try {
        const [status, error, data] = await handler(b, dry);
        if (error) {
          await audit({ action: type, ...target, dry, result: 'refused', reason: error, client });
          return [status, { ok: false, error }];
        }
        await audit({ action: type, ...target, dry, result: 'ok', client });
        return [200, { ok: true, ...data }];
      } catch (err) {
        await audit({ action: type, ...target, dry, result: 'error', reason: String(err.message).slice(0, 120), client });
        return [500, { ok: false, error: 'Action failed' }];
      }
    },
  };
}
