// Wires authentication, companions and fleet modules into the HTTP server.
// server.js calls gate() before routing, handle() for the routes owned here, and
// decoratePcs()/sampleFleet() while building each snapshot.
import fs from 'node:fs';
import path from 'node:path';
import { createAuthStore, isCompanionId, ROLES } from './auth.js';
import { createCompanionHub, MAX_REPORT_BYTES, MAX_RESULT_BYTES } from './companions.js';
import { attachExtensions, createCollectLoop, createSampler, FLEET_NAMES, loadFleetModules, toJson } from './extensions.js';
import { createGuard, createRateLimiter, csrfError, isCompanionPath, isPublicPath, requiredRole, roleAllows, SESSION_COOKIE } from './guard.js';
import { accessPage, loginPage } from './pages.js';
import { createFleetNotify } from './push.js';

const LONG_POLL_MS = 25_000;
// Fleet modules whose every action changes machines: signed-in admin only, checked before the module runs.
const ADMIN_ONLY_FLEET = new Set(['management']);
const HTML_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** The host's own entry, for when the SSH fleet returns nothing (no peers configured). */
export function localPcFrom(snapshot) {
  const host = snapshot?.system?.host || {};
  const cpu = snapshot?.system?.cpu || {};
  const memory = snapshot?.system?.memory || {};
  const root = snapshot?.storage?.filesystems?.find((d) => d.mount === '/');
  const pc = { id: 'local', status: 'online', hostname: host.hostname, platform: 'Linux', uptime: host.uptimeSec, model: cpu.model, cores: cpu.cores, cpu: cpu.usagePct };
  if (memory.total) pc.memory = { total: memory.total, used: memory.used };
  if (root) pc.disk = { root: '/', total: root.totalBytes, used: root.usedBytes };
  pc.seen = snapshot?.ts ?? Date.now();
  return pc;
}

export async function createTransport({
  dataDir, env = process.env, host = '127.0.0.1', tls = false, fleetDir, sendJson, readJsonBody, getSnapshot,
  now = Date.now, log = console.error,
}) {
  const auth = createAuthStore({ dir: dataDir, now });
  const guard = createGuard({ auth, env, host, tls });
  const startup = guard.mode();
  if (startup.error) throw new Error(startup.error);

  const loginLimiter = createRateLimiter({ now });
  const pairLimiter = createRateLimiter({ max: 5, globalMax: 30, now });
  const auditFile = path.join(dataDir, 'access-audit.log');
  function audit(entry) {
    try {
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      fs.appendFileSync(auditFile, `${JSON.stringify({ ts: new Date(now()).toISOString(), ...entry })}\n`, { mode: 0o600 });
    } catch { /* auditing must not break requests */ }
  }

  const hub = createCompanionHub({ listPaired: () => auth.listCompanions(), now, audit });
  const { modules, errors: loadErrors } = await loadFleetModules({ dir: fleetDir, log });
  let localBare = null;
  const collectLoop = createCollectLoop(modules, { getPc: () => localBare, now, log });
  const sampler = createSampler(modules, {
    loadErrors,
    log,
    notifyFor: createFleetNotify({ now, log }),
    dataDirFor: (name) => {
      const dir = path.join(dataDir, 'fleet', name);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      return dir;
    },
  });
  const remoteCommands = env.APM_REMOTE_COMMANDS === '1';

  const respond = (req, res, status, body) => sendJson(req, res, status, body);

  function html(res, status, body) {
    res.writeHead(status, HTML_HEADERS);
    res.end(body);
  }

  function redirect(res, location) {
    res.writeHead(303, { Location: location, 'Cache-Control': 'no-store' });
    res.end();
  }

  function wantsHtml(req) {
    return String(req.headers.accept || '').includes('text/html');
  }

  /**
   * Access check for every request. Returns true when it already answered
   * (refused or redirected); otherwise sets req.apmIdentity and returns false.
   */
  function gate(req, res, url) {
    const { pathname } = url;
    const method = req.method || 'GET';
    if (isCompanionPath(pathname)) return false; // companions authenticate in handle()
    const identity = guard.identify(req);
    req.apmIdentity = identity;
    if (method !== 'GET' && method !== 'HEAD') {
      const err = csrfError(req, { viaCookie: ['cookie', 'access'].includes(identity?.via) || pathname === '/api/auth/login' });
      if (err) {
        respond(req, res, 403, { ok: false, error: err });
        return true;
      }
    }
    if (isPublicPath(pathname)) return false;
    if (!identity) {
      if ((method === 'GET' || method === 'HEAD') && !pathname.startsWith('/api/') && wantsHtml(req)) {
        redirect(res, `/login${pathname === '/' ? '' : `?next=${encodeURIComponent(pathname)}`}`);
      } else {
        respond(req, res, 401, { ok: false, error: 'Sign in required' });
      }
      return true;
    }
    if (identity.via !== 'off' && !guard.isSecure(req)) {
      respond(req, res, 403, { ok: false, error: 'HTTPS required' });
      return true;
    }
    if (!roleAllows(identity.role, requiredRole(method, pathname))) {
      respond(req, res, 403, { ok: false, error: 'Admin role required' });
      return true;
    }
    return false;
  }

  function requireManager(req) {
    const id = req.apmIdentity;
    if (!id || id.role !== 'admin') throw new HttpError(403, 'Admin role required');
    if (id.via === 'off') throw new HttpError(403, 'Authentication is off; manage keys with node src/transport/cli.js');
    return id;
  }

  function companionFrom(req) {
    const header = String(req.headers.authorization || '');
    const rec = header.startsWith('Bearer apmc_') ? auth.verifyCompanion(header.slice(7).trim()) : null;
    if (!rec) throw new HttpError(401, 'Companion not paired');
    if (!guard.isSecure(req)) throw new HttpError(403, 'HTTPS required');
    return rec;
  }

  async function body(req, limit) {
    const type = String(req.headers['content-type'] || '');
    if (!type.startsWith('application/json')) throw new HttpError(415, 'Send JSON');
    try {
      return (await readJsonBody(req, limit)) ?? {};
    } catch (err) {
      throw new HttpError(err.message.includes('too large') ? 413 : 400, err.message.includes('too large') ? 'Request body too large' : 'Invalid JSON');
    }
  }

  function makeSend(identity, name) {
    return (pcId, payload) => {
      if (!remoteCommands) return Promise.reject(new Error('Remote commands are off on this host (APM_REMOTE_COMMANDS=1 enables them)'));
      if (identity?.via === 'off' || identity?.role !== 'admin') return Promise.reject(new Error('Remote commands need a signed-in admin'));
      return hub.send(pcId, name, payload, { actor: identity.keyId });
    };
  }

  async function routes(req, res, url) {
    const { pathname } = url;
    const method = req.method;
    const id = req.apmIdentity;
    const mode = guard.mode().mode;

    if (method === 'GET' && pathname === '/login') {
      if (mode === 'off' || id?.via === 'access') return redirect(res, '/');
      return html(res, 200, loginPage({ secure: guard.isSecure(req) }));
    }
    if (method === 'GET' && pathname === '/access') return html(res, 200, accessPage());

    if (method === 'GET' && pathname === '/api/auth/session') {
      return respond(req, res, 200, {
        mode,
        authenticated: Boolean(id && id.via !== 'off'),
        via: id?.via ?? null,
        role: id?.role ?? null,
        label: id?.label ?? null,
        secure: guard.isSecure(req),
        remoteCommands,
      });
    }

    if (method === 'POST' && pathname === '/api/auth/login') {
      if (mode === 'off') throw new HttpError(400, 'Authentication is off');
      if (!guard.isSecure(req)) throw new HttpError(403, 'HTTPS required');
      const who = guard.clientAddress(req);
      if (loginLimiter.blocked(who)) throw new HttpError(429, 'Too many attempts; wait 15 minutes');
      const key = auth.verifyKey((await body(req)).key);
      if (!key) {
        loginLimiter.fail(who);
        audit({ event: 'login', ok: false, from: who });
        throw new HttpError(401, 'That key is not valid');
      }
      loginLimiter.reset(who);
      audit({ event: 'login', ok: true, keyId: key.id, from: who });
      res.setHeader('Set-Cookie', guard.sessionCookie(auth.issueSession(key), req, 30 * 86_400));
      return respond(req, res, 200, { ok: true, role: key.role, label: key.label });
    }

    if (method === 'POST' && pathname === '/api/auth/logout') {
      res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
      return respond(req, res, 200, { ok: true });
    }

    if (pathname === '/api/auth/keys' && method === 'GET') {
      requireManager(req);
      return respond(req, res, 200, { keys: auth.listKeys() });
    }
    if (pathname === '/api/auth/keys' && method === 'POST') {
      const who = requireManager(req);
      const b = await body(req);
      if (!ROLES.includes(b.role)) throw new HttpError(400, 'Role must be admin, viewer or reset');
      let created;
      try { created = auth.createKey({ role: b.role, label: b.label }); } catch (err) { throw new HttpError(400, err.message); }
      audit({ event: 'key-create', keyId: created.id, role: created.role, by: who.keyId });
      return respond(req, res, 200, { ok: true, ...created });
    }
    if (pathname === '/api/auth/keys/revoke' && method === 'POST') {
      const who = requireManager(req);
      const b = await body(req);
      const remaining = auth.listKeys();
      const target = remaining.find((k) => k.id === b.id);
      if (!target) throw new HttpError(404, 'No such key');
      if (target.role === 'admin' && remaining.filter((k) => k.role === 'admin').length === 1) {
        throw new HttpError(409, 'Keep at least one admin key (create another first, or use the CLI)');
      }
      auth.revokeKey(b.id);
      audit({ event: 'key-revoke', keyId: b.id, by: who.keyId });
      return respond(req, res, 200, { ok: true });
    }
    if (pathname === '/api/auth/sessions/rotate' && method === 'POST') {
      const who = requireManager(req);
      auth.rotateSessions();
      audit({ event: 'sessions-rotate', by: who.keyId });
      return respond(req, res, 200, { ok: true });
    }
    if (pathname === '/api/auth/companions' && method === 'GET') {
      requireManager(req);
      return respond(req, res, 200, { companions: hub.summary(), pairings: auth.listPairings(), remoteCommands });
    }
    if (pathname === '/api/auth/companions/revoke' && method === 'POST') {
      const who = requireManager(req);
      const b = await body(req);
      const cid = String(b.id || '').replace(/^c-/, '');
      if (!auth.revokeCompanion(cid)) throw new HttpError(404, 'No such companion');
      hub.pcs(); // drop its state and fail queued commands now
      audit({ event: 'companion-revoke', companionId: cid, by: who.keyId });
      return respond(req, res, 200, { ok: true });
    }
    if (pathname === '/api/auth/pair' && method === 'POST') {
      const who = requireManager(req);
      const b = await body(req);
      let pairing;
      try { pairing = auth.createPairing({ label: b.label }); } catch (err) { throw new HttpError(400, err.message); }
      audit({ event: 'pair-create', by: who.keyId });
      return respond(req, res, 200, { ok: true, ...pairing });
    }

    /* ---------- Companion runtime ---------- */

    if (pathname === '/api/companion/pair' && method === 'POST') {
      if (!guard.isSecure(req)) throw new HttpError(403, 'HTTPS required');
      const who = guard.clientAddress(req);
      if (pairLimiter.blocked(who)) throw new HttpError(429, 'Too many attempts; wait 15 minutes');
      const b = await body(req);
      if (!isCompanionId(b.id)) throw new HttpError(400, 'Invalid companion id');
      const paired = auth.redeemPairing(b.code, { id: b.id, label: b.label, hostname: b.hostname });
      if (!paired) {
        pairLimiter.fail(who);
        audit({ event: 'pair', ok: false, from: who });
        throw new HttpError(401, 'Pairing code is wrong, used or expired');
      }
      pairLimiter.reset(who);
      audit({ event: 'pair', ok: true, companionId: paired.id, from: who });
      return respond(req, res, 200, { ok: true, id: paired.id, label: paired.label, token: paired.token, pcId: `c-${paired.id}` });
    }
    if (pathname === '/api/companion/report' && method === 'POST') {
      const rec = companionFrom(req);
      let ack;
      try { ack = hub.report(rec.id, await body(req, MAX_REPORT_BYTES)); } catch (err) { throw err instanceof HttpError ? err : new HttpError(400, err.message); }
      return respond(req, res, 200, { ok: true, pcId: `c-${rec.id}`, intervalMs: 10_000, ...ack });
    }
    if (pathname === '/api/companion/commands' && method === 'GET') {
      const rec = companionFrom(req);
      req.on('close', () => { if (!res.writableEnded) hub.cancelWait(rec.id); });
      const commands = await hub.waitForCommands(rec.id, LONG_POLL_MS);
      if (res.destroyed) return undefined;
      return respond(req, res, 200, { commands });
    }
    if (pathname === '/api/companion/result' && method === 'POST') {
      const rec = companionFrom(req);
      const accepted = hub.result(rec.id, await body(req, MAX_RESULT_BYTES));
      return respond(req, res, accepted ? 200 : 404, { ok: accepted });
    }

    /* ---------- Fleet module actions ---------- */

    const fleet = /^\/api\/fleet\/([a-z]+)$/.exec(pathname);
    if (fleet && method === 'POST') {
      const name = fleet[1];
      const mod = FLEET_NAMES.includes(name) ? modules.get(name) : null;
      if (typeof mod?.action !== 'function') throw new HttpError(404, 'Not found');
      // With auth off nobody is signed in, so modules get at most 'viewer'. Management can act on
      // this host directly (and wake other PCs), so it needs a signed-in admin before dispatch.
      const signedIn = ['cookie', 'bearer', 'access'].includes(id.via);
      const role = signedIn && id.role === 'admin' ? 'admin' : 'viewer';
      if (ADMIN_ONLY_FLEET.has(name) && !(signedIn && role === 'admin')) {
        throw new HttpError(403, signedIn ? 'Admin role required' : 'Sign in as an admin first (create a key with node src/transport/cli.js keys add --role admin)');
      }
      const b = await body(req, 256 * 1024);
      try {
        const out = await mod.action({ body: b, role, send: makeSend(id, name), now: now(), snapshot: getSnapshot() });
        return respond(req, res, 200, toJson(out ?? { ok: true }, 2 * 1024 * 1024));
      } catch (err) {
        const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 500 ? err.status : 500;
        if (status === 500) log(`[fleet] ${name}.action failed: ${err.message}`);
        throw new HttpError(status, status === 500 ? 'Action failed' : err.message);
      }
    }
    return false;
  }

  /** Handles routes owned here. Resolves true when it answered. */
  async function handle(req, res, url) {
    try {
      const out = await routes(req, res, url);
      return out !== false;
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      if (!res.headersSent) await respond(req, res, err.status, { ok: false, error: err.message });
      return true;
    }
  }

  /** snapshot.pcs: the SSH fleet (or the host alone), host extensions, then companions. */
  function decoratePcs(snapshot, fleetPcs) {
    const pcs = Array.isArray(fleetPcs) ? [...fleetPcs] : [];
    let i = pcs.findIndex((p) => p?.id === 'local');
    if (i < 0) {
      pcs.unshift(localPcFrom(snapshot));
      i = 0;
    }
    const first = !localBare;
    localBare = pcs[i];
    if (first) collectLoop.runOnce().catch(() => {}); // results attach from the next snapshot
    pcs[i] = attachExtensions(pcs[i], collectLoop.values());
    return hub.merge(pcs);
  }

  async function sampleFleet(snapshot, at = now()) {
    return sampler.sample(snapshot, at);
  }

  collectLoop.start();

  return {
    gate,
    handle,
    decoratePcs,
    sampleFleet,
    stillValid: (identity) => guard.stillValid(identity, now()),
    mode: () => guard.mode().mode,
    hasFleetModules: modules.size > 0 || Object.keys(loadErrors).length > 0,
    close() {
      collectLoop.stop();
      hub.close();
    },
    // for tests
    auth,
    hub,
  };
}
