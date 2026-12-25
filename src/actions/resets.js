import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { promisify } from 'node:util';
import { resolveReset, T3_HOME } from '../collectors/limits.js';
import { DATA_DIR } from '../notify/store.js';

const outcomes = ['reset', 'noCredit', 'nothingToReset', 'alreadyRedeemed'];

// Match the local T3 CLI's Effect RPC protocol. Never forward a session to
// a configured remote host, follow redirects, or accept an RPC name from MCP.
export async function connectT3() {
  const runtime = JSON.parse(await fs.readFile(path.join(T3_HOME, 'userdata/server-runtime.json'), 'utf8'));
  const url = new URL('/api/auth/websocket-ticket', runtime.origin);
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('Local T3 required');
  const localBin = path.join(os.homedir(), '.local/bin/t3');
  const binary = process.env.APM_T3_BIN || await fs.access(localBin).then(() => localBin, () => 't3');
  const { stdout } = await promisify(execFile)(binary, [
    'auth', 'session', 'issue', '--base-dir', T3_HOME, '--scope', 'providers:manage',
    '--ttl', '1m', '--label', 'Monitor reset', '--token-only',
  ], { timeout: 10000 });
  const response = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { authorization: 'Bearer ' + stdout.trim() } });
  if (!response.ok) throw Error('T3 authentication failed');
  const { ticket } = await response.json();
  if (!ticket) throw Error('Missing T3 ticket');
  url.protocol = 'ws:';
  url.pathname = '/ws';
  url.search = new URLSearchParams({ orchestrationProtocol: '2', clientCapabilities: 'settingsSecretReferences,httpUsageLimitSources', wsTicket: ticket });
  return new WebSocket(url);
}

export function consume(socket, instanceId, creditId) {
  return new Promise(resolve => {
    const timer = setTimeout(() => finish('unknown'), 45000);
    let sent = false;
    function finish(outcome) {
      clearTimeout(timer);
      resolve(outcome);
      socket.close();
    }
    socket.onerror = socket.onclose = () => finish(sent ? 'unknown' : 'unavailable');
    socket.onopen = () => {
      sent = true;
      socket.send(JSON.stringify({ _tag: 'Request', id: '1', tag: 'provider.consumeResetCredit',
        payload: { instanceId, creditId }, headers: [] }));
    };
    socket.onmessage = ({ data }) => {
      let msg;
      try { msg = JSON.parse(data); } catch { return finish('unknown'); }
      if (msg._tag !== 'Exit' || msg.requestId !== '1') return;
      const result = msg.exit?._tag === 'Success' && msg.exit.value?.outcome;
      finish(outcomes.includes(result) ? result : 'unknown');
    };
  });
}

// Never replace an existing receipt. A definitive noCredit spent nothing,
// so a later explicit request can claim the next slot (including after upgrade).
async function claimReceipt(folder, ref, accountId, pending) {
  for (let attempt = 0; ; attempt++) {
    const file = path.join(folder, ref + (attempt ? '.' + attempt : '') + '.jsonl');
    try {
      await fs.writeFile(file, pending, { flag: 'wx', mode: 0o600 });
      return file;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    const text = await fs.readFile(file, 'utf8').catch(() => '');
    if (!text.endsWith('\n')) return null;
    try {
      const rows = text.trimEnd().split('\n').map(line => JSON.parse(line));
      if (rows.length !== 2 || rows.some(row => row.accountId !== accountId) ||
          rows[0].outcome !== 'pending' || rows[1].outcome !== 'noCredit') return null;
    } catch { return null; }
  }
}

export function createRedeemer({ dir = DATA_DIR, lookup = resolveReset, connect = connectT3, notify } = {}) {
  const busy = new Set();
  return async function redeem({ accountId, ref }, actor) {
    if (typeof accountId !== 'string' || typeof ref !== 'string' || !/^[a-f0-9]{64}$/.test(ref)) return 'invalid';
    if (busy.has(accountId)) return 'busy';
    busy.add(accountId);
    try {
      const option = await lookup(accountId, ref);
      if (!option) return 'stale';
      // An exclusive receipt survives simultaneous callers, crashes and lost replies.
      const folder = path.join(dir, 'resets');
      await fs.mkdir(folder, { recursive: true, mode: 0o700 });
      const record = outcome => JSON.stringify({ at: Date.now(), actor, accountId, outcome }) + '\n';
      const file = await claimReceipt(folder, ref, accountId, record('pending'));
      if (!file) return 'duplicate';
      let outcome;
      try {
        const socket = await connect();
        outcome = await consume(socket, accountId, option.creditId);
      } catch { outcome = 'unavailable'; }
      await fs.appendFile(file, record(outcome));
      if (outcome === 'nothingToReset' || outcome === 'unavailable') {
        await fs.rename(file, file + '.' + Date.now());
      }
      if (outcome === 'reset' || outcome === 'unknown') {
        notify?.({ key: 'redeem:' + ref, at: Date.now(), category: 'limits',
          title: outcome === 'reset' ? option.label + ' used a reset' : 'Check reset status for ' + option.label,
          body: option.reset.label + ' · requested by ' + actor });
      }
      return outcome;
    } finally { busy.delete(accountId); }
  };
}
