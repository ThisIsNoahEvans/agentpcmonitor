import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';

let prevCpu = null;
let prevNet = null;
let prevDisk = null;
let prevTimestamp = 0;

// Static host info cached once at startup
const STATIC_HOST = {
  hostname: os.hostname(),
  platform: `${os.type()} ${os.release()}`,
  arch: os.arch(),
};

const CPU_MODEL = (() => {
  try {
    const content = fsSync.readFileSync('/proc/cpuinfo', 'utf8');
    for (const line of content.split('\n')) {
      if (line.startsWith('model name')) {
        const m = line.split(':')[1]?.trim();
        if (m) return m;
      }
    }
  } catch {}
  return os.cpus()[0]?.model || 'Unknown CPU';
})();

// Discover sysfs cpufreq paths once — reading these takes ~0.1ms vs parsing 40KB /proc/cpuinfo
const CPUFREQ_PATHS = (() => {
  const paths = [];
  try {
    const entries = fsSync.readdirSync('/sys/devices/system/cpu');
    for (const e of entries) {
      if (!/^cpu\d+$/.test(e)) continue;
      const p = `/sys/devices/system/cpu/${e}/cpufreq/scaling_cur_freq`;
      if (fsSync.existsSync(p)) paths.push(p);
    }
  } catch {}
  return paths;
})();

let cachedIps = [];
let ipsUpdatedAt = 0;
let cachedAvgMhz = 0;
let freqUpdatedAt = 0;

function parseCpuStat(content) {
  const lines = content.split('\n');
  const cores = [];
  let total = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith('cpu')) {
      if (total) break; // cpu lines are always at the top of /proc/stat
      continue;
    }
    const parts = line.trim().split(/\s+/);
    const name = parts[0];
    const u = Number(parts[1]) || 0;
    const n = Number(parts[2]) || 0;
    const s = Number(parts[3]) || 0;
    const id = Number(parts[4]) || 0;
    const io = Number(parts[5]) || 0;
    const irq = Number(parts[6]) || 0;
    const sirq = Number(parts[7]) || 0;
    const st = Number(parts[8]) || 0;
    const idle = id + io;
    const active = u + n + s + irq + sirq + st;
    const entry = { name, idle, active, total: idle + active };
    if (name === 'cpu') total = entry;
    else if (name.length > 3 && name.charCodeAt(3) >= 48 && name.charCodeAt(3) <= 57) cores.push(entry);
  }
  return { total, cores };
}

function calcUsage(prev, curr) {
  if (!prev || !curr) return 0;
  const dTotal = curr.total - prev.total;
  const dActive = curr.active - prev.active;
  if (dTotal <= 0) return 0;
  return Math.max(0, Math.min(100, (dActive / dTotal) * 100));
}

function parseMeminfo(content) {
  let total = 0;
  let memFree = 0;
  let memAvailable = null;
  let buffers = 0;
  let cached = 0;
  let sReclaimable = 0;
  let shmem = 0;
  let swapTotal = 0;
  let swapFree = 0;

  for (const line of content.split('\n')) {
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const key = line.slice(0, colon);
    const val = parseInt(line.slice(colon + 1), 10);
    if (!Number.isFinite(val)) continue;
    const bytes = val * 1024;
    if (key === 'MemTotal') total = bytes;
    else if (key === 'MemFree') memFree = bytes;
    else if (key === 'MemAvailable') memAvailable = bytes;
    else if (key === 'Buffers') buffers = bytes;
    else if (key === 'Cached') cached = bytes;
    else if (key === 'SReclaimable') sReclaimable = bytes;
    else if (key === 'Shmem') shmem = bytes;
    else if (key === 'SwapTotal') swapTotal = bytes;
    else if (key === 'SwapFree') swapFree = bytes;
  }

  const available = memAvailable ?? memFree;
  const used = Math.max(0, total - available);
  const swapUsed = Math.max(0, swapTotal - swapFree);
  return {
    total,
    used,
    available,
    buffers,
    cached: cached + sReclaimable,
    shared: shmem,
    usedPct: total > 0 ? (used / total) * 100 : 0,
    swapTotal,
    swapUsed,
    swapPct: swapTotal > 0 ? (swapUsed / swapTotal) * 100 : 0,
  };
}

function parseNetDev(content) {
  let rxBytes = 0;
  let txBytes = 0;
  const interfaces = [];
  const lines = content.split('\n');
  for (let i = 2; i < lines.length; i++) {
    const line = lines[i];
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const iface = line.slice(0, idx).trim();
    if (iface === 'lo' || iface.startsWith('veth') || iface.startsWith('docker') || iface.startsWith('br-')) continue;
    const parts = line.slice(idx + 1).trim().split(/\s+/);
    const rx = Number(parts[0]) || 0;
    const tx = Number(parts[8]) || 0;
    rxBytes += rx;
    txBytes += tx;
    interfaces.push({ name: iface, rxBytes: rx, txBytes: tx });
  }
  return { rxBytes, txBytes, interfaces };
}

function parseDiskStats(content) {
  let readBytes = 0;
  let writeBytes = 0;
  const devices = [];
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 14) continue;
    const dev = parts[2];
    if (!/^(sd[a-z]+|nvme\d+n\d+|vd[a-z]+)$/.test(dev)) continue;
    const r = (Number(parts[5]) || 0) * 512;
    const w = (Number(parts[9]) || 0) * 512;
    readBytes += r;
    writeBytes += w;
    devices.push({ name: dev, readBytes: r, writeBytes: w });
  }
  return { readBytes, writeBytes, devices };
}

function readAvgCpuMhz(now, skipFreq) {
  if (skipFreq) return cachedAvgMhz;
  if (now - freqUpdatedAt < 2000 && cachedAvgMhz > 0) return cachedAvgMhz;
  if (CPUFREQ_PATHS.length) {
    let sumKhz = 0;
    let count = 0;
    for (let i = 0; i < CPUFREQ_PATHS.length; i++) {
      try {
        const v = parseInt(fsSync.readFileSync(CPUFREQ_PATHS[i], 'utf8'), 10);
        if (v > 0) {
          sumKhz += v;
          count += 1;
        }
      } catch {}
    }
    if (count > 0) {
      cachedAvgMhz = Math.round(sumKhz / count / 1000);
      freqUpdatedAt = now;
      return cachedAvgMhz;
    }
  }
  try {
    const content = fsSync.readFileSync('/proc/cpuinfo', 'utf8');
    let sum = 0;
    let count = 0;
    for (const line of content.split('\n')) {
      if (line.startsWith('cpu MHz')) {
        const v = Number(line.split(':')[1]?.trim());
        if (Number.isFinite(v)) {
          sum += v;
          count += 1;
        }
      }
    }
    if (count > 0) {
      cachedAvgMhz = Math.round(sum / count);
      freqUpdatedAt = now;
    }
  } catch {}
  return cachedAvgMhz;
}

function getLocalIpsCached(now) {
  if (now - ipsUpdatedAt < 30_000 && cachedIps.length) return cachedIps;
  const nets = os.networkInterfaces();
  const ips = [];
  for (const [name, addrs] of Object.entries(nets)) {
    if (!addrs) continue;
    for (const a of addrs) {
      if (!a.internal && a.family === 'IPv4') {
        ips.push({ iface: name, address: a.address });
      }
    }
  }
  cachedIps = ips;
  ipsUpdatedAt = now;
  return ips;
}

export async function collectSystem({ active = true } = {}) {
  const now = Date.now();
  const [statRaw, memRaw, netRaw, diskRaw] = await Promise.all([
    fs.readFile('/proc/stat', 'utf8'),
    fs.readFile('/proc/meminfo', 'utf8'),
    fs.readFile('/proc/net/dev', 'utf8'),
    fs.readFile('/proc/diskstats', 'utf8'),
  ]);

  const currCpu = parseCpuStat(statRaw);
  const currNet = parseNetDev(netRaw);
  const currDisk = parseDiskStats(diskRaw);
  const dtSec = prevTimestamp > 0 ? Math.max(0.1, (now - prevTimestamp) / 1000) : 0;

  const totalCpuPct = prevCpu ? calcUsage(prevCpu.total, currCpu.total) : 0;
  const perCorePct = currCpu.cores.map((c, idx) =>
    prevCpu && prevCpu.cores[idx] ? Number(calcUsage(prevCpu.cores[idx], c).toFixed(1)) : 0
  );

  const rxRate = prevNet && dtSec > 0 ? Math.max(0, (currNet.rxBytes - prevNet.rxBytes) / dtSec) : 0;
  const txRate = prevNet && dtSec > 0 ? Math.max(0, (currNet.txBytes - prevNet.txBytes) / dtSec) : 0;

  const readRate = prevDisk && dtSec > 0 ? Math.max(0, (currDisk.readBytes - prevDisk.readBytes) / dtSec) : 0;
  const writeRate = prevDisk && dtSec > 0 ? Math.max(0, (currDisk.writeBytes - prevDisk.writeBytes) / dtSec) : 0;

  prevCpu = currCpu;
  prevNet = currNet;
  prevDisk = currDisk;
  prevTimestamp = now;

  const [l1, l5, l15] = os.loadavg();
  const avgMhz = readAvgCpuMhz(now, !active);

  return {
    host: {
      ...STATIC_HOST,
      uptimeSec: Math.floor(os.uptime()),
      ips: getLocalIpsCached(now),
    },
    cpu: {
      model: CPU_MODEL,
      cores: currCpu.cores.length || os.cpus().length,
      usagePct: Number(totalCpuPct.toFixed(1)),
      perCorePct,
      avgMhz,
      loadAvg: [Number(l1.toFixed(2)), Number(l5.toFixed(2)), Number(l15.toFixed(2))],
    },
    memory: parseMeminfo(memRaw),
    network: {
      rxBytesPerSec: Math.round(rxRate),
      txBytesPerSec: Math.round(txRate),
      interfaces: currNet.interfaces,
    },
    diskIo: {
      readBytesPerSec: Math.round(readRate),
      writeBytesPerSec: Math.round(writeRate),
    },
  };
}
