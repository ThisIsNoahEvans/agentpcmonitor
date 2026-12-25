// Request access policy: who is asking (dashboard key, browser session or nobody),
// whether the connection is private enough to send credentials over, and which
// role each route needs. Pure apart from the auth store, so it is tested directly.
import { isLoopbackAddress, isLoopbackHost } from '../actions/index.js';

export const SESSION_COOKIE = 'apm_session';

// Readable without signing in: the login page and what an installed PWA needs to start.
const PUBLIC_EXACT = new Set(['/login', '/api/auth/login', '/api/auth/logout', '/api/auth/session', '/api/health',
  '/manifest.webmanifest', '/icon.svg', '/sw.js']);
const PUBLIC_PREFIX = ['/icons/'];

// POST routes any signed-in role may use. Everything else that changes state needs admin.
const VIEWER_POST_EXACT = new Set(['/mcp', '/api/auth/logout', '/api/push/subscribe', '/api/push/unsubscribe', '/api/push/prefs',
  '/api/push/snooze', '/api/push/test', '/api/push/test-digest']);
// The module receives the role and must check it before mutating; /api/fleet/management is
// additionally admin-only in index.js, and auth-off passes role 'viewer'.
const VIEWER_POST_PREFIX = ['/api/fleet/'];

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    try { out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim()); } catch { /* malformed */ }
  }
  return out;
}

export function isPublicPath(pathname) {
  return PUBLIC_EXACT.has(pathname) || PUBLIC_PREFIX.some((p) => pathname.startsWith(p));
}

export function isCompanionPath(pathname) {
  return pathname.startsWith('/api/companion/');
}

export function requiredRole(method, pathname) {
  if (method === 'GET' || method === 'HEAD') return 'viewer';
  if (VIEWER_POST_EXACT.has(pathname) || VIEWER_POST_PREFIX.some((p) => pathname.startsWith(p))) return 'viewer';
  return 'admin';
}

const rank = { viewer: 1, reset: 1, admin: 2 };
export const roleAllows = (have, need) => (rank[have] || 0) >= (rank[need] || 99);

/**
 * Auth mode, decided per request so adding the first key switches auth on at once:
 *   APM_AUTH=off       never (only allowed when HOST is loopback and TLS is off)
 *   APM_AUTH=required  always
 *   APM_AUTH=access    Cloudflare Access visitors relayed by APM_TRUST_PROXY are admins; others need a key
 *   APM_AUTH=auto      (default) when any key exists or HOST is not loopback
 * A damaged auth.json always means required: the store never fails open.
 */
export function resolveAuthMode({ env = process.env, host = '127.0.0.1', hasKeys = false, damaged = false } = {}) {
  const setting = String(env.APM_AUTH || 'auto').toLowerCase();
  if (!['auto', 'off', 'required', 'access'].includes(setting)) return { mode: 'required', error: `Unknown APM_AUTH value "${env.APM_AUTH}"` };
  if (damaged) return { mode: 'required', error: null };
  if (setting === 'access') {
    if (!parseTrustedProxies(env.APM_TRUST_PROXY).size) return { mode: 'required', error: 'APM_AUTH=access needs APM_TRUST_PROXY set to the address cloudflared connects from' };
    return { mode: 'access', error: null };
  }
  if (setting === 'off') {
    if (!isLoopbackHost(host)) return { mode: 'required', error: 'APM_AUTH=off is only allowed when HOST is a loopback address' };
    return { mode: 'off', error: null };
  }
  if (setting === 'required' || hasKeys || !isLoopbackHost(host)) return { mode: 'required', error: null };
  return { mode: 'off', error: null };
}

/** Comma-separated addresses of reverse proxies whose X-Forwarded-* headers are believed. */
export function parseTrustedProxies(value) {
  return new Set(String(value || '').split(',').map((s) => s.trim().replace(/^::ffff:/, '')).filter(Boolean));
}

function forwardedProto(req) {
  const xfp = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (xfp) return xfp;
  const cf = req.headers['cf-visitor'];
  if (cf) {
    try { return String(JSON.parse(cf).scheme || '').toLowerCase(); } catch { /* ignore */ }
  }
  return '';
}

/**
 * Is this connection private enough to carry credentials?
 * - native TLS, or
 * - a loopback socket (the browser is on this machine, or a local proxy such as
 *   cloudflared terminated TLS) unless that proxy says the visitor used plain http, or
 * - a trusted proxy that says the visitor used https.
 */
export function isSecureRequest(req, { tls = false, trustedProxies = new Set() } = {}) {
  if (tls) return true;
  const remote = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  const proto = forwardedProto(req);
  if (isLoopbackAddress(remote)) return proto !== 'http';
  return trustedProxies.has(remote) && proto === 'https';
}

/**
 * Did this request come through Cloudflare Access? Only a listed proxy is believed, and
 * only for https visitors carrying the assertion Access adds, so direct LAN requests and
 * a tunnel whose Access policy was removed still need a key.
 */
export function isAccessRequest(req, { trustedProxies = new Set() } = {}) {
  const remote = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  return trustedProxies.has(remote) && forwardedProto(req) === 'https' && Boolean(req.headers['cf-access-jwt-assertion']);
}

/** Is the browser's view of this request https (decides the cookie Secure flag)? */
export function isHttpsRequest(req, { tls = false, trustedProxies = new Set() } = {}) {
  if (tls) return true;
  const remote = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  return (isLoopbackAddress(remote) || trustedProxies.has(remote)) && forwardedProto(req) === 'https';
}

/** Client address for rate limiting: the forwarded address only when a trusted or local proxy sent it. */
export function clientAddress(req, { trustedProxies = new Set() } = {}) {
  const remote = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  if (isLoopbackAddress(remote) || trustedProxies.has(remote)) {
    const fwd = req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (fwd) return String(fwd);
  }
  return remote || 'unknown';
}

/**
 * Cross-site request forgery defence for browser (cookie) requests:
 * SameSite=Strict cookies, plus Origin or Sec-Fetch-Site must show the request
 * came from this origin. Bearer-token requests are not sent by browsers on their
 * own, so they skip this. Returns an error string or null.
 */
export function csrfError(req, { viaCookie }) {
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return 'Cross-site request refused';
  const origin = req.headers.origin;
  if (origin && origin !== 'null') {
    let originHost;
    try { originHost = new URL(origin).host; } catch { return 'Cross-origin request refused'; }
    if (originHost !== req.headers.host) return 'Cross-origin request refused';
  } else if (origin === 'null') {
    return 'Cross-origin request refused';
  }
  if (viaCookie && !origin && !site) return 'Same-origin request required';
  return null;
}

/** Fixed-window limiter for failed sign-in and pairing attempts. */
export function createRateLimiter({ max = 10, windowMs = 15 * 60_000, globalMax = 100, now = Date.now } = {}) {
  const hits = new Map();
  let global = { start: now(), count: 0 };
  const bucket = (key) => {
    let b = hits.get(key);
    if (!b || now() - b.start >= windowMs) {
      b = { start: now(), count: 0 };
      hits.set(key, b);
    }
    return b;
  };
  return {
    blocked(key) {
      if (now() - global.start >= windowMs) global = { start: now(), count: 0 };
      return global.count >= globalMax || bucket(key).count >= max;
    },
    fail(key) {
      bucket(key).count += 1;
      global.count += 1;
      if (hits.size > 10_000) hits.clear();
    },
    reset(key) { hits.delete(key); },
  };
}

/**
 * identify(req) -> { role, via: 'off'|'access'|'cookie'|'bearer', keyId, label, gen, exp } | null
 * gen and exp let long-lived streams notice revocation, rotation and expiry.
 */
export function createGuard({ auth, env = process.env, host = '127.0.0.1', tls = false }) {
  const trustedProxies = parseTrustedProxies(env.APM_TRUST_PROXY);
  const opts = { tls, trustedProxies };

  const mode = () => resolveAuthMode({ env, host, hasKeys: auth.hasKeys(), damaged: auth.isDamaged() });

  function identify(req) {
    const header = String(req.headers.authorization || '');
    if (header.startsWith('Bearer apm_')) {
      const key = auth.verifyKey(header.slice(7).trim());
      return key ? { role: key.role, via: 'bearer', keyId: key.id, label: key.label, gen: null, exp: null } : null;
    }
    if (mode().mode === 'access' && isAccessRequest(req, opts)) {
      return { role: 'admin', via: 'access', keyId: 'cloudflare-access', label: 'Cloudflare Access', gen: null, exp: null };
    }
    const cookie = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (cookie) {
      const s = auth.verifySession(cookie);
      if (s) return { role: s.key.role, via: 'cookie', keyId: s.key.id, label: s.key.label, gen: auth.sessionGeneration(), exp: s.exp };
    }
    if (mode().mode === 'off') return { role: 'admin', via: 'off', keyId: null, label: null, gen: null, exp: null };
    return null;
  }

  // Long-lived streams re-check their identity so revocation and expiry end them.
  function stillValid(identity, at = Date.now()) {
    if (!identity) return false;
    if (identity.via === 'off' || identity.via === 'access') return mode().mode === identity.via;
    if (identity.exp != null && identity.exp <= at) return false;
    if (identity.via === 'cookie' && identity.gen !== auth.sessionGeneration()) return false;
    return auth.listKeys().some((k) => k.id === identity.keyId && k.role === identity.role);
  }

  function sessionCookie(value, req, maxAgeSec = 30 * 86_400) {
    const secure = isHttpsRequest(req, opts) ? '; Secure' : '';
    return `${SESSION_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${secure}`;
  }

  return {
    mode,
    identify,
    stillValid,
    sessionCookie,
    isSecure: (req) => isSecureRequest(req, opts),
    clientAddress: (req) => clientAddress(req, opts),
    trustedProxies,
  };
}
