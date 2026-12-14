import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expandHome } from '../env.js';
import { activity, probe } from './pcProbe.js';

const script = `${activity}\n${probe}\nprobe().then(data => console.log(JSON.stringify(data)));\n`;
const dbPath = expandHome(process.env.T3_STATE_DB) ||
  path.join(expandHome(process.env.T3CODE_HOME) || path.join(os.homedir(), '.t3'), 'userdata', 'statev2.sqlite');

export function readPC(target) {
  return new Promise((resolve, reject) => {
    const child = execFile('ssh', ['-T', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes',
      '-oConnectTimeout=4', '-oClearAllForwardings=yes', '-oForwardAgent=no', '--', target, 'node -'],
    { timeout: 9000, maxBuffer: 128 * 1024 }, (error, stdout) => {
      if (error) return reject(error);
      try {
        const pc = JSON.parse(stdout);
        if (typeof pc.hostname !== 'string' || !pc.memory?.total || !pc.disk?.total ||
            (pc.threads !== null && !Array.isArray(pc.threads))) throw Error('Invalid PC report');
        resolve(pc);
      } catch (err) { reject(err); }
    });
    child.stdin.on('error', reject);
    child.stdin.end(script);
  });
}

export function createFleet(config = '', read = readPC) {
  const targets = [...new Set(config.split(',').map(s => s.trim()).filter(Boolean))];
  const peers = targets.filter(t => /^[\w][\w.@:-]*$/.test(t)).map(target => ({
    target, label: target.split('@').pop(), status: 'connecting', next: 0, busy: false,
  }));
  if (peers.length !== targets.length) console.warn('Ignoring invalid APM_SSH_PCS entries');
  let threads = null;
  let nextLocal = 0;

  return (snapshot, active, now = Date.now()) => {
    if (!peers.length) return [];
    if (active && now >= nextLocal) {
      threads = activity(DatabaseSync, dbPath);
      nextLocal = now + 5000;
    }
    const { host, cpu, memory } = snapshot.system;
    const root = snapshot.storage.filesystems.find(d => d.mount === '/');
    const local = {
      id: 'local', status: 'online', hostname: host.hostname, platform: 'Linux',
      uptime: host.uptimeSec, model: cpu.model, cores: cpu.cores, cpu: cpu.usagePct,
      memory: { total: memory.total, used: memory.used },
      disk: root && { root: '/', total: root.totalBytes, used: root.usedBytes }, threads,
    };
    return [local, ...peers.map((p, i) => {
      if (active && !p.busy && now >= p.next) {
        p.busy = true;
        p.next = now + 15000;
        read(p.target).then(data => {
          p.data = data;
          p.seen = now;
          p.status = 'online';
        }).catch(() => {
          p.status = 'offline';
        }).finally(() => { p.busy = false; });
      }
      const status = p.status === 'online' && now - p.seen > 30000 ? 'stale' : p.status;
      return { hostname: p.label, ...p.data, id: 'peer-' + i, status, seen: p.seen };
    })];
  };
}
