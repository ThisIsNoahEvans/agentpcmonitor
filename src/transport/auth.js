// Credentials for the dashboard and paired companions, kept in one owner-only
// JSON file (auth.json in APM_DATA_DIR). Only hashes of secrets are stored; the
// plain values are shown once when created. The server and the CLI both edit the
// file, so every change re-reads it first and replaces it atomically, and readers
// notice edits (for example a revocation from the CLI) within a second.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const ROLES = ['admin', 'viewer', 'reset'];
export const SESSION_TTL_MS = 30 * 86_400_000;
export const PAIRING_TTL_MS = 10 * 60_000;
const MAX_PAIRING_TTL_MS = 60 * 60_000;
const RELOAD_CHECK_MS = 1_000;
const LABEL_RE = /^[\w .@:+()-]{1,60}$/u;
const COMPANION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KEY_RE = /^apm_([0-9a-f]{12})_([A-Za-z0-9_-]{43})$/;
const COMPANION_TOKEN_RE = /^apmc_([0-9a-f-]{36})_([A-Za-z0-9_-]{43})$/;
const PAIR_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const secret = () => crypto.randomBytes(32).toString('base64url');

function sameHash(a, b) {
  const x = Buffer.from(String(a), 'hex');
  const y = Buffer.from(String(b), 'hex');
  return x.length === 32 && y.length === 32 && crypto.timingSafeEqual(x, y);
}

export function cleanLabel(label, fallback) {
  const s = String(label ?? '').trim();
  if (!s) return fallback;
  if (!LABEL_RE.test(s)) throw new Error('Labels use up to 60 letters, digits, spaces and . @ : + ( ) - _');
  return s;
}

export function isCompanionId(id) {
  return typeof id === 'string' && COMPANION_ID_RE.test(id);
}

function emptyState() {
  return { version: 1, sessionSecret: crypto.randomBytes(32).toString('hex'), keys: [], pairings: [], companions: [] };
}

function normalise(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  return {
    version: 1,
    sessionSecret: typeof s.sessionSecret === 'string' && s.sessionSecret.length >= 64 ? s.sessionSecret : emptyState().sessionSecret,
    keys: Array.isArray(s.keys) ? s.keys.filter((k) => k && ROLES.includes(k.role) && typeof k.hash === 'string') : [],
    pairings: Array.isArray(s.pairings) ? s.pairings.filter((p) => p && typeof p.hash === 'string') : [],
    companions: Array.isArray(s.companions) ? s.companions.filter((c) => c && isCompanionId(c.id) && typeof c.hash === 'string') : [],
  };
}

export function createAuthStore({ dir, now = Date.now } = {}) {
  if (!dir) throw new Error('createAuthStore needs a data directory');
  const file = path.join(dir, 'auth.json');
  let state = null;
  let stamp = null; // mtimeMs:size of the file we last read
  let checkedAt = 0;

  function statStamp() {
    try {
      const st = fs.statSync(file);
      return `${st.mtimeMs}:${st.size}`;
    } catch (err) {
      if (err.code === 'ENOENT') return 'missing';
      throw err;
    }
  }

  function readFresh() {
    const nextStamp = statStamp();
    if (nextStamp === 'missing') {
      state = state && stamp === 'missing' ? state : emptyState();
    } else {
      try {
        state = normalise(JSON.parse(fs.readFileSync(file, 'utf8')));
      } catch (err) {
        // Never fall open: a damaged file means nobody is trusted until it is fixed.
        console.error(`[auth] could not read ${file}: ${err.message}`);
        state = { ...emptyState(), keys: [], companions: [], damaged: true };
      }
    }
    stamp = nextStamp;
    checkedAt = now();
    return state;
  }

  function current() {
    if (!state || now() - checkedAt >= RELOAD_CHECK_MS) {
      if (!state || statStamp() !== stamp) readFresh();
      else checkedAt = now();
    }
    return state;
  }

  // Read, change and atomically replace, so a concurrent CLI edit is not lost.
  function mutate(change) {
    const s = readFresh();
    if (s.damaged) throw new Error(`${file} is damaged; fix or move it aside first`);
    const result = change(s);
    s.pairings = s.pairings.filter((p) => p.expiresAt > now());
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
    readFresh();
    return result;
  }

  /* ---------- Dashboard keys ---------- */

  function createKey({ role = 'viewer', label } = {}) {
    if (!ROLES.includes(role)) throw new Error(`Role must be ${ROLES.join(' or ')}`);
    const id = crypto.randomBytes(6).toString('hex');
    const value = secret();
    const record = { id, role, label: cleanLabel(label, `${role} key`), hash: sha256(value), createdAt: now() };
    mutate((s) => { s.keys.push(record); });
    return { id, role, label: record.label, key: `apm_${id}_${value}` };
  }

  function verifyKey(token) {
    const m = KEY_RE.exec(String(token || ''));
    if (!m) return null;
    const rec = current().keys.find((k) => k.id === m[1]);
    return rec && sameHash(rec.hash, sha256(m[2])) ? rec : null;
  }

  function setResetAccess(id, enabled) {
    return mutate(s => {
      const key = s.keys.find(k => k.id === id);
      if (!key || !['viewer', 'reset'].includes(key.role)) throw Error('Expected a viewer or reset key ID');
      key.role = enabled ? 'reset' : 'viewer';
    });
  }

  function revokeKey(id) {
    return mutate((s) => {
      const before = s.keys.length;
      s.keys = s.keys.filter((k) => k.id !== id);
      return before !== s.keys.length;
    });
  }

  const listKeys = () => current().keys.map(({ id, role, label, createdAt }) => ({ id, role, label, createdAt }));
  const hasKeys = () => current().keys.length > 0;
  const isDamaged = () => Boolean(current().damaged);

  /* ---------- Browser sessions (signed cookies bound to a key) ---------- */

  function sign(body) {
    return crypto.createHmac('sha256', Buffer.from(current().sessionSecret, 'hex')).update(body).digest('base64url');
  }

  function issueSession(key, ttlMs = SESSION_TTL_MS) {
    const body = `${key.id}.${now() + ttlMs}.${crypto.randomBytes(9).toString('base64url')}`;
    return `${body}.${sign(body)}`;
  }

  // A session stays valid only while its key exists and the signing secret is unchanged.
  function verifySession(value) {
    const parts = String(value || '').split('.');
    if (parts.length !== 4) return null;
    const body = parts.slice(0, 3).join('.');
    const mac = Buffer.from(parts[3]);
    const want = Buffer.from(sign(body));
    if (mac.length !== want.length || !crypto.timingSafeEqual(mac, want)) return null;
    const exp = Number(parts[1]);
    if (!Number.isFinite(exp) || exp <= now()) return null;
    const key = current().keys.find((k) => k.id === parts[0]);
    return key ? { key, exp, sid: parts[2] } : null;
  }

  function rotateSessions() {
    mutate((s) => { s.sessionSecret = crypto.randomBytes(32).toString('hex'); });
  }

  /* ---------- Companion pairing ---------- */

  function createPairing({ label, ttlMs = PAIRING_TTL_MS } = {}) {
    const ttl = Math.min(Math.max(Number(ttlMs) || PAIRING_TTL_MS, 60_000), MAX_PAIRING_TTL_MS);
    const bytes = crypto.randomBytes(16);
    const raw = [...bytes].map((b) => PAIR_ALPHABET[b % PAIR_ALPHABET.length]).join(''); // 80 bits
    const code = raw.match(/.{4}/g).join('-');
    const record = { id: crypto.randomBytes(4).toString('hex'), hash: sha256(raw), label: cleanLabel(label, null), createdAt: now(), expiresAt: now() + ttl };
    mutate((s) => { s.pairings.push(record); });
    return { code, expiresAt: record.expiresAt, label: record.label };
  }

  // Single use: the code is removed whether or not the companion then succeeds.
  function redeemPairing(code, { id, label, hostname } = {}) {
    if (!isCompanionId(id)) throw new Error('Invalid companion id');
    const raw = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (raw.length !== 16) return null;
    const hash = sha256(raw);
    return mutate((s) => {
      const pairing = s.pairings.find((p) => p.expiresAt > now() && sameHash(p.hash, hash));
      if (!pairing) return null;
      s.pairings = s.pairings.filter((p) => p !== pairing);
      const value = secret();
      const name = pairing.label || cleanLabel(String(label || hostname || '').replace(/[^\w .@:+()-]/gu, '').slice(0, 60), 'Companion');
      // Re-pairing an existing id (recovery) replaces its secret and keeps its stable id.
      const existing = s.companions.find((c) => c.id === id);
      if (existing) Object.assign(existing, { hash: sha256(value), label: name, pairedAt: now() });
      else s.companions.push({ id, label: name, hash: sha256(value), createdAt: now(), pairedAt: now() });
      return { id, label: name, token: `apmc_${id}_${value}` };
    });
  }

  function verifyCompanion(token) {
    const m = COMPANION_TOKEN_RE.exec(String(token || ''));
    if (!m) return null;
    const rec = current().companions.find((c) => c.id === m[1]);
    return rec && sameHash(rec.hash, sha256(m[2])) ? rec : null;
  }

  function revokeCompanion(id) {
    return mutate((s) => {
      const before = s.companions.length;
      s.companions = s.companions.filter((c) => c.id !== id);
      return before !== s.companions.length;
    });
  }

  const listCompanions = () => current().companions.map(({ id, label, createdAt, pairedAt }) => ({ id, label, createdAt, pairedAt }));
  const listPairings = () => current().pairings.filter((p) => p.expiresAt > now()).map(({ id, label, expiresAt }) => ({ id, label, expiresAt }));
  const sessionGeneration = () => current().sessionSecret.slice(0, 16);

  return {
    file,
    createKey, verifyKey, setResetAccess, revokeKey, listKeys, hasKeys, isDamaged,
    issueSession, verifySession, rotateSessions, sessionGeneration,
    createPairing, redeemPairing, listPairings, verifyCompanion, revokeCompanion, listCompanions,
  };
}
