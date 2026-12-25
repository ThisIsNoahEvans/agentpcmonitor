import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAuthStore } from '../src/transport/auth.js';
import { run as cli } from '../src/transport/cli.js';
import {
  createGuard, createRateLimiter, csrfError, isSecureRequest, parseCookies, requiredRole, resolveAuthMode, roleAllows,
} from '../src/transport/guard.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'apm-auth-'));
const req = (headers = {}, remoteAddress = '127.0.0.1') => ({ headers, socket: { remoteAddress } });

test('keys are shown once, stored hashed and revocable', () => {
  const dir = tmp();
  const auth = createAuthStore({ dir });
  const admin = auth.createKey({ role: 'admin', label: 'Laptop' });
  assert.match(admin.key, /^apm_[0-9a-f]{12}_/);
  const raw = fs.readFileSync(auth.file, 'utf8');
  const secret = admin.key.replace(/^apm_[0-9a-f]{12}_/, ''); // may itself contain "_"
  assert.equal(secret.length, 43);
  assert.ok(!raw.includes(secret), 'secret must not be stored');
  assert.equal((fs.statSync(auth.file).mode & 0o777).toString(8), '600');
  assert.equal(auth.verifyKey(admin.key).role, 'admin');
  assert.equal(auth.verifyKey(admin.key.slice(0, -1) + (admin.key.endsWith('A') ? 'B' : 'A')), null);
  assert.equal(auth.verifyKey('apm_nope'), null);
  assert.throws(() => auth.createKey({ role: 'root' }));
  assert.throws(() => auth.createKey({ role: 'viewer', label: '<script>' }));
  assert.ok(auth.revokeKey(admin.id));
  assert.equal(auth.verifyKey(admin.key), null);
});

test('sessions end on key revocation, rotation and expiry', () => {
  const dir = tmp();
  let t = 1_000_000;
  const auth = createAuthStore({ dir, now: () => t });
  const k = auth.createKey({ role: 'viewer', label: 'Phone' });
  const rec = auth.verifyKey(k.key);
  const cookie = auth.issueSession(rec, 60_000);
  assert.equal(auth.verifySession(cookie).key.id, k.id);
  assert.equal(auth.verifySession(cookie.replace(/.$/, (c) => (c === 'a' ? 'b' : 'a'))), null, 'tampered');
  t += 61_000;
  assert.equal(auth.verifySession(cookie), null, 'expired');
  const fresh = auth.issueSession(rec);
  auth.rotateSessions();
  assert.equal(auth.verifySession(fresh), null, 'rotated');
  const again = auth.issueSession(rec);
  auth.revokeKey(k.id);
  assert.equal(auth.verifySession(again), null, 'revoked');
});

test('the server notices CLI edits to auth.json within a second', () => {
  const dir = tmp();
  let t = 0;
  const server = createAuthStore({ dir, now: () => t });
  assert.equal(server.hasKeys(), false);
  cli(['keys', 'add', '--role', 'admin', '--label', 'ops'], { dir, print: () => {} });
  assert.equal(server.hasKeys(), false, 'cached for up to a second');
  t += 1_000;
  assert.equal(server.hasKeys(), true);
  const [key] = server.listKeys();
  cli(['keys', 'revoke', key.id], { dir, print: () => {} });
  t += 1_000;
  assert.equal(server.hasKeys(), false);
});

test('a damaged auth file trusts nobody and forces auth on', () => {
  const dir = tmp();
  const auth = createAuthStore({ dir });
  const k = auth.createKey({ role: 'admin' });
  fs.writeFileSync(auth.file, '{not json');
  const reread = createAuthStore({ dir });
  assert.equal(reread.verifyKey(k.key), null);
  assert.equal(reread.isDamaged(), true);
  assert.equal(resolveAuthMode({ host: '127.0.0.1', damaged: true }).mode, 'required');
  assert.throws(() => reread.createKey({ role: 'admin' }), /damaged/);
});

test('pairing codes are single use, expire, and re-pairing keeps the stable id', () => {
  const dir = tmp();
  let t = 5_000_000;
  const auth = createAuthStore({ dir, now: () => t });
  const id = '0b7c8f0e-1111-4222-8333-944455556666';
  const { code } = auth.createPairing({ label: 'Win laptop' });
  assert.match(code, /^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/);
  assert.throws(() => auth.redeemPairing(code, { id: 'not-a-uuid' }));
  const first = auth.redeemPairing(code.toLowerCase(), { id, hostname: 'win' });
  assert.equal(first.label, 'Win laptop');
  assert.equal(auth.verifyCompanion(first.token).id, id);
  assert.equal(auth.redeemPairing(code, { id }), null, 'single use');

  const expired = auth.createPairing({});
  t += 11 * 60_000;
  assert.equal(auth.redeemPairing(expired.code, { id }), null, 'expired');

  const again = auth.createPairing({});
  const second = auth.redeemPairing(again.code, { id, hostname: 'win-renamed' });
  assert.equal(auth.verifyCompanion(first.token), null, 'old secret replaced');
  assert.equal(auth.verifyCompanion(second.token).id, id);
  assert.equal(auth.listCompanions().length, 1);
  assert.ok(auth.revokeCompanion(id));
  assert.equal(auth.verifyCompanion(second.token), null);
});

test('auth mode: off only on loopback without keys, unless forced', () => {
  assert.equal(resolveAuthMode({ host: '127.0.0.1', hasKeys: false }).mode, 'off');
  assert.equal(resolveAuthMode({ host: '127.0.0.1', hasKeys: true }).mode, 'required');
  assert.equal(resolveAuthMode({ host: '0.0.0.0', hasKeys: false }).mode, 'required');
  assert.equal(resolveAuthMode({ env: { APM_AUTH: 'required' }, host: '::1' }).mode, 'required');
  const off = resolveAuthMode({ env: { APM_AUTH: 'off' }, host: '0.0.0.0' });
  assert.equal(off.mode, 'required');
  assert.match(off.error, /loopback/);
  assert.ok(resolveAuthMode({ env: { APM_AUTH: 'maybe' } }).error);
});

test('roles: viewers read and manage their own push device; admin for everything else', () => {
  assert.equal(requiredRole('GET', '/api/stats'), 'viewer');
  assert.equal(requiredRole('GET', '/api/stream'), 'viewer');
  for (const p of ['/api/push/subscribe', '/api/push/snooze', '/api/fleet/health', '/api/auth/logout']) assert.equal(requiredRole('POST', p), 'viewer', p);
  for (const p of ['/api/push/thresholds', '/api/actions/kill-process', '/api/storage/cleanup', '/api/limits/refresh', '/api/auth/keys', '/api/whatever']) {
    assert.equal(requiredRole('POST', p), 'admin', p);
  }
  assert.ok(roleAllows('admin', 'viewer'));
  assert.ok(!roleAllows('viewer', 'admin'));
  assert.ok(!roleAllows(undefined, 'viewer'));
});

test('CSRF: cross-site and origin-less cookie POSTs are refused', () => {
  const host = 'monitor.example';
  assert.equal(csrfError(req({ host, origin: 'https://monitor.example' }), { viaCookie: true }), null);
  assert.equal(csrfError(req({ host, 'sec-fetch-site': 'same-origin' }), { viaCookie: true }), null);
  assert.ok(csrfError(req({ host, origin: 'https://evil.example' }), { viaCookie: true }));
  assert.ok(csrfError(req({ host, origin: 'null' }), { viaCookie: false }));
  assert.ok(csrfError(req({ host, 'sec-fetch-site': 'cross-site' }), { viaCookie: false }));
  assert.ok(csrfError(req({ host }), { viaCookie: true }), 'cookie POST needs Origin or Sec-Fetch-Site');
  assert.equal(csrfError(req({ host }), { viaCookie: false }), null, 'bearer/curl');
});

test('transport security: loopback proxies, trusted proxies and plain LAN http', () => {
  assert.ok(isSecureRequest(req({}, '127.0.0.1')));
  assert.ok(isSecureRequest(req({ 'x-forwarded-proto': 'https' }, '::ffff:127.0.0.1')));
  assert.ok(!isSecureRequest(req({ 'x-forwarded-proto': 'http' }, '127.0.0.1')));
  assert.ok(!isSecureRequest(req({}, '192.168.1.20')));
  assert.ok(!isSecureRequest(req({ 'x-forwarded-proto': 'https' }, '192.168.1.20')), 'untrusted proxy header');
  assert.ok(isSecureRequest(req({ 'x-forwarded-proto': 'https' }, '10.0.0.2'), { trustedProxies: new Set(['10.0.0.2']) }));
  assert.ok(isSecureRequest(req({}, '192.168.1.20'), { tls: true }));
});

test('guard identifies bearer keys and cookies, and stillValid tracks revocation', () => {
  const dir = tmp();
  const auth = createAuthStore({ dir });
  const k = auth.createKey({ role: 'viewer', label: 'tv' });
  const guard = createGuard({ auth, env: {}, host: '127.0.0.1' });
  assert.equal(guard.mode().mode, 'required');
  assert.equal(guard.identify(req({})), null);
  const bearer = guard.identify(req({ authorization: `Bearer ${k.key}` }));
  assert.equal(bearer.role, 'viewer');
  const cookie = auth.issueSession(auth.verifyKey(k.key));
  const viaCookie = guard.identify(req({ cookie: `other=1; apm_session=${encodeURIComponent(cookie)}` }));
  assert.equal(viaCookie.via, 'cookie');
  assert.ok(guard.stillValid(viaCookie));
  auth.rotateSessions();
  assert.ok(!guard.stillValid(viaCookie));
  assert.ok(guard.stillValid(bearer));
  auth.revokeKey(k.id);
  assert.ok(!guard.stillValid(bearer));
  assert.match(guard.sessionCookie('x', req({ 'x-forwarded-proto': 'https' })), /HttpOnly; SameSite=Strict; Max-Age=\d+; Secure/);
  assert.ok(!guard.sessionCookie('x', req({})).includes('Secure'));
  assert.deepEqual(parseCookies('a=%E0%A4%A; b=2'), { b: '2' });
});

test('rate limiter blocks repeated failures per client and globally', () => {
  let t = 0;
  const rl = createRateLimiter({ max: 2, globalMax: 3, windowMs: 1000, now: () => t });
  rl.fail('a');
  rl.fail('a');
  assert.ok(rl.blocked('a'));
  assert.ok(!rl.blocked('b'));
  rl.fail('b');
  assert.ok(rl.blocked('c'), 'global cap');
  t = 1000;
  assert.ok(!rl.blocked('a'));
});

test('reset access is reversible without replacing the bot key or changing admins', t => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const auth = createAuthStore({ dir });
  const bot = auth.createKey({ role: 'viewer' });
  const admin = auth.createKey({ role: 'admin' });
  const toggle = (id, access) => cli(['keys', 'resets', id, '--access', access], { dir, print() {} });
  toggle(bot.id, 'on');
  assert.equal(createAuthStore({ dir }).verifyKey(bot.key).role, 'reset');
  assert.throws(() => toggle(admin.id, 'on'));
  toggle(bot.id, 'off');
  assert.equal(createAuthStore({ dir }).verifyKey(bot.key).role, 'viewer');
});
