import { execFile } from 'node:child_process';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { activity, machineDetails, probe } from './pcProbe.js';

const script = `${activity}\n${machineDetails}\n${probe}\nprobe().then(data => console.log(JSON.stringify(data)));\n`;
const numeric = value => typeof value === 'number' && Number.isFinite(value);
const capacity = value => value && numeric(value.total) && value.total > 0 && numeric(value.used);

export function readPC(target) {
  return new Promise((resolve, reject) => {
    const child = execFile('ssh', ['-T', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes',
      '-oConnectTimeout=4', '-oClearAllForwardings=yes', '-oForwardAgent=no', '--', target, 'node -'],
    { timeout: 9000, maxBuffer: 512 * 1024 }, (error, stdout) => {
      if (error) return reject(error);
      try {
        const pc = JSON.parse(stdout);
        if (typeof pc?.hostname !== 'string' || !capacity(pc.memory) ||
            (pc.disk !== null && !capacity(pc.disk)) ||
            (pc.threads !== null && !Array.isArray(pc.threads))) throw Error('Invalid PC report');
        resolve(pc);
      } catch (err) { reject(err); }
    });
    // An installed forced command can finish without reading stdin.
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error); });
    child.stdin.end(script);
  });
}

export function createFleet(config = '', read = readPC) {
  const targets = [...new Set(config.split(',').map(s => s.trim()).filter(Boolean))];
  const peers = targets.filter(t => /^[\w][\w.@:-]*$/.test(t)).map(target => ({
    target, id: 'peer-' + createHash('sha256').update(target).digest('hex').slice(0, 24), label: target.split('@').pop(), status: 'connecting', next: 0, busy: false,
  }));
  if (peers.length !== targets.length) console.warn('Ignoring invalid APM_SSH_PCS entries');
  let details;
  let nextLocal = 0;
  let samplingLocal = false;
  let inFlight = 0;

  return (snapshot, active, now = Date.now()) => {
    if (active && !samplingLocal && now >= nextLocal) {
      nextLocal = now + 15000;
      samplingLocal = true;
      probe().then(data => { details = data; }, () => { details = undefined; })
        .finally(() => { samplingLocal = false; });
    }
    const { host, cpu, memory } = snapshot.system;
    const root = snapshot.storage.filesystems.find(d => d.mount === '/');
    const local = {
      ...details,
      id: 'local', status: 'online', seen: now, hostname: host.hostname,
      platform: os.type() === 'Windows_NT' ? 'Windows' : os.type(),
      uptime: host.uptimeSec, model: cpu.model, cores: cpu.cores, cpu: cpu.usagePct,
      memory: { ...details?.memory, total: memory.total, used: memory.used },
      disk: root ? { root: '/', total: root.totalBytes, used: root.usedBytes } : details?.disk ?? null,
      threads: details?.threads ?? null,
      gpu: details?.gpu ?? (snapshot.hardware?.gpu?.available ? [snapshot.hardware.gpu] : null),
      limits: snapshot.limits ?? null, usage: snapshot.usage ?? null,
    };
    return [local, ...peers.map(p => {
      if (active && inFlight < 4 && !p.busy && now >= p.next) {
        p.busy = true;
        inFlight++;
        p.next = now + 15000;
        const started = performance.now();
        Promise.resolve().then(() => read(p.target)).then(data => {
          p.data = data;
          p.seen = now + Math.round(performance.now() - started);
          p.status = 'online';
        }).catch(() => {
          p.status = 'offline';
        }).finally(() => { p.busy = false; inFlight--; });
      }
      const status = p.status === 'online' && now - p.seen > 30000 ? 'stale' : p.status;
      return { hostname: p.label, threads: null, ...p.data, id: p.id, status, seen: p.seen ?? null };
    })];
  };
}
