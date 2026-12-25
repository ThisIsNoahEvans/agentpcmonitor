import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { peerId } from './peerId.js';

const exec = promisify(execFile);
async function readReport(target) {
  const { stdout } = await exec('ssh', ['-T', '-n', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes',
    '-oConnectTimeout=4', '-oClearAllForwardings=yes', '-oForwardAgent=no', '--', target,
    'cat ~/.cache/agentpcmonitor/runners.json'], { timeout: 7000, maxBuffer: 512 * 1024 });
  return JSON.parse(stdout);
}

export function runnerPeers(config = '', read = readReport) {
  const peers = [...new Set(config.split(',').map(s => s.trim()).filter(s => /^[\w][\w.@:-]*$/.test(s)))]
    .map(target => ({ target, pcId: peerId(target), host: target.split('@').pop(), next: 0 }));
  return (now = Date.now()) => {
    const rows = [], unavailable = [];
    for (const p of peers) {
      if (now >= p.next && !p.pending) {
        p.next = now + 10000;
        p.pending = read(p.target).then(({ at, runners }) => {
          if (!Number.isFinite(at) || !Array.isArray(runners) || !runners.every(r =>
            typeof r?.agentName === 'string' && r.agentName && r.service &&
            ['busy', 'idle', 'down', 'standby'].includes(r.state) && Number.isFinite(r.workBytes))) {
            throw Error('Invalid runner report');
          }
          p.at = at;
          p.runners = runners;
        }).catch(() => { /* Retain the last sample until it expires. */ })
          .finally(() => { p.pending = null; });
      }
      if (!p.runners || Math.abs(now - p.at) > 35000) {
        unavailable.push({ host: p.host, pcId: p.pcId });
        continue;
      }
      for (const r of p.runners) {
        rows.push({ ...r, pcId: p.pcId, host: p.host, name: r.agentName, service: { ...r.service, unit: null } });
      }
    }
    return { rows, unavailable };
  };
}
