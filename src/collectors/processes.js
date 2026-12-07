import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export async function collectProcesses(limit = 15) {
  try {
    const { stdout } = await execFileAsync(
      'ps',
      ['-eo', 'pid=,user=,pcpu=,pmem=,rss=,comm=,args=', '--sort=-pcpu'],
      { timeout: 3000, maxBuffer: 4 * 1024 * 1024 }
    );
    const rows = [];
    for (const line of stdout.split('\n')) {
      const m = line.trim().match(/^(\d+)\s+(\S+)\s+([\d.]+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(.*)$/);
      if (!m) continue;
      const pid = Number(m[1]);
      if (pid === process.pid) continue;
      rows.push({
        pid,
        user: m[2],
        cpuPct: Number(m[3]),
        memPct: Number(m[4]),
        rssBytes: Number(m[5]) * 1024,
        comm: m[6],
        cmd: m[7].slice(0, 140),
      });
    }
    const topCpu = rows.slice(0, limit);
    const topMem = [...rows].sort((a, b) => b.rssBytes - a.rssBytes).slice(0, limit);
    return { totalCount: rows.length, topCpu, topMem };
  } catch {
    return { totalCount: 0, topCpu: [], topMem: [] };
  }
}
