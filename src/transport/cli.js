#!/usr/bin/env node
// Host-side access management. Works whether or not the server is running: it
// edits auth.json in APM_DATA_DIR and the server notices within a second.
import '../env.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_DIR } from '../notify/store.js';
import { createAuthStore } from './auth.js';

const USAGE = `Usage: node src/transport/cli.js <command>
  keys add --role admin|viewer|reset --label NAME   Create a dashboard key (shown once)
  keys list                                   List keys (no secrets)
  keys resets ID --access on|off              Toggle free MCP reset access for a viewer
  keys revoke ID                              Revoke a key and sign out its browsers
  pair [--label NAME] [--minutes 10]          Create a one-time companion pairing code
  companions list                             List paired companions
  companions revoke ID                        Revoke a companion (id or c-<id>)
  sessions rotate                             Sign out every browser (keys stay valid)
  status                                      Show the auth file and counts
Data directory: ${DATA_DIR} (APM_DATA_DIR)`;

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

const when = (t) => (t ? new Date(t).toISOString().replace('T', ' ').slice(0, 16) : '-');

export function run(argv, { dir = DATA_DIR, print = console.log } = {}) {
  const opts = args(argv);
  const auth = createAuthStore({ dir });
  const [group, action, target] = opts._;

  if (group === 'keys' && action === 'add') {
    const k = auth.createKey({ role: opts.role || 'viewer', label: typeof opts.label === 'string' ? opts.label : undefined });
    print(`Created ${k.role} key "${k.label}" (${k.id}). Copy it now; it is not shown again:\n\n  ${k.key}\n`);
    return 0;
  }
  if (group === 'keys' && action === 'resets') {
    if (!['on', 'off'].includes(opts.access)) throw Error('Choose --access on or off');
    auth.setResetAccess(target, opts.access === 'on');
    print(`Reset access ${opts.access} for ${target}`);
    return 0;
  }
  if (group === 'keys' && action === 'list') {
    const keys = auth.listKeys();
    if (!keys.length) print('No keys. Authentication is off on a loopback HOST until one exists.');
    for (const k of keys) print(`${k.id}  ${k.role.padEnd(6)}  ${when(k.createdAt)}  ${k.label}`);
    return 0;
  }
  if (group === 'keys' && action === 'revoke') {
    if (!target) throw new Error('keys revoke needs an id');
    print(auth.revokeKey(target) ? `Revoked ${target}.` : `No key ${target}.`);
    return 0;
  }
  if (group === 'pair') {
    const minutes = Number(opts.minutes) || 10;
    const p = auth.createPairing({ label: typeof opts.label === 'string' ? opts.label : undefined, ttlMs: minutes * 60_000 });
    print(`Pairing code (single use, expires ${when(p.expiresAt)} UTC):\n\n  ${p.code}\n\nOn the companion PC run:\n  node src/transport/companion.js pair --host https://YOUR-MONITOR --code ${p.code}\n`);
    return 0;
  }
  if (group === 'companions' && action === 'list') {
    const list = auth.listCompanions();
    if (!list.length) print('No companions paired.');
    for (const c of list) print(`c-${c.id}  paired ${when(c.pairedAt)}  ${c.label}`);
    return 0;
  }
  if (group === 'companions' && action === 'revoke') {
    if (!target) throw new Error('companions revoke needs an id');
    const id = target.replace(/^c-/, '');
    print(auth.revokeCompanion(id) ? `Revoked c-${id}.` : `No companion ${target}.`);
    return 0;
  }
  if (group === 'sessions' && action === 'rotate') {
    auth.rotateSessions();
    print('All browser sessions are signed out. Keys still work for signing in again.');
    return 0;
  }
  if (group === 'status') {
    print(`Auth file: ${auth.file}${auth.isDamaged() ? ' (DAMAGED: nobody can sign in until it is fixed)' : ''}`);
    print(`Keys: ${auth.listKeys().length}  Companions: ${auth.listCompanions().length}  Open pairing codes: ${auth.listPairings().length}`);
    return 0;
  }
  print(USAGE);
  return group ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = run(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
