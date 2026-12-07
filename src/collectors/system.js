import fs from 'node:fs/promises';
import os from 'node:os';

let prevCpu = null;
let prevNet = null;
let prevDisk = null;
let prevTimestamp = 0;

function parseCpuStat(content) {
  const lines = content.split('\n');
  const cores = [];
  let total = null;
  for (const line of lines) {
    if (!line.startsWith('cpu')) continue;
    const parts = line.trim().split(/\s+/);
    const name = parts[0];
    const nums = parts.slice(1).map(Number);
    // user, nice, system, idle, iowait, irq, softirq, steal
    const idle = (nums[3] || 0) + (nums[4] || 0);
    const active = (nums[0] || 0) + (nums[1] || 0) + (nums[2] || 0) + (nums[5] || 0) + (nums[6] || 0) + (nums[7] || 0);
    const entry = { name, idle, active, total: idle + active };
    if (name === 'cpu') total = entry;
    else if (/^cpu\d+$/.test(name)) cores.push(entry);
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
  const map = {};
  for (const line of content.split('\n')) {
    const m = line.match(/^(\w+):\s+(\d+)/);
    if (m) map[m[1]] = Number(m[2]) * 1024; // kB -> bytes
  }
  const total = map.MemTotal || 0;
  const available = map.MemAvailable ?? (map.MemFree || 0);
  const used = Math.max(0, total - available);
  const cached = (map.Cached || 0) + (map.SReclaimable || 0);
  const buffers = map.Buffers || 0;
  const shared = map.Shmem || 0;
  const swapTotal = map.SwapTotal || 0;
  const swapFree = map.SwapFree || 0;
  const swapUsed = Math.max(0, swapTotal - swapFree);
  return {
    total,
    used,
    available,
    buffers,
    cached,
    shared,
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
  for (const line of content.split('\n').slice(2)) {
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const iface = line.slice(0, idx).trim();
    if (iface === 'lo' || iface.startsWith('veth') || iface.startsWith('docker') || iface.startsWith('br-')) continue;
    const parts = line.slice(idx + 1).trim().split(/\s+/).map(Number);
    const rx = parts[0] || 0;
    const tx = parts[8] || 0;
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
    const parts = line.trim().split(/\s+/);
    if (parts.length < 14) continue;
    const dev = parts[2];
    // Whole physical disks only (sda, sdb, nvme0n1, etc.)
    if (!/^(sd[a-z]+|nvme\d+n\d+|vd[a-z]+)$/.test(dev)) continue;
    const sectorsRead = Number(parts[5]) || 0;
    const sectorsWritten = Number(parts[9]) || 0;
    const r = sectorsRead * 512;
    const w = sectorsWritten * 512;
    readBytes += r;
    writeBytes += w;
    devices.push({ name: dev, readBytes: r, writeBytes: w });
  }
  return { readBytes, writeBytes, devices };
}

async function getCpuFreqAndModel() {
  try {
    const content = await fs.readFile('/proc/cpuinfo', 'utf8');
    let model = '';
    const freqs = [];
    for (const line of content.split('\n')) {
      if (!model && line.startsWith('model name')) {
        model = line.split(':')[1]?.trim() || '';
      } else if (line.startsWith('cpu MHz')) {
        const v = Number(line.split(':')[1]?.trim());
        if (!Number.isNaN(v)) freqs.push(v);
      }
    }
    const avgMhz = freqs.length ? freqs.reduce((a, b) => a + b, 0) / freqs.length : 0;
    return { model: model || os.cpus()[0]?.model || 'Unknown CPU', avgMhz: Math.round(avgMhz) };
  } catch {
    return { model: os.cpus()[0]?.model || 'Unknown CPU', avgMhz: 0 };
  }
}

function getLocalIps() {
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
  return ips;
}

export async function collectSystem() {
  const now = Date.now();
  const [statRaw, memRaw, netRaw, diskRaw, cpuInfo] = await Promise.all([
    fs.readFile('/proc/stat', 'utf8'),
    fs.readFile('/proc/meminfo', 'utf8'),
    fs.readFile('/proc/net/dev', 'utf8'),
    fs.readFile('/proc/diskstats', 'utf8'),
    getCpuFreqAndModel(),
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

  return {
    host: {
      hostname: os.hostname(),
      platform: `${os.type()} ${os.release()}`,
      arch: os.arch(),
      uptimeSec: Math.floor(os.uptime()),
      ips: getLocalIps(),
    },
    cpu: {
      model: cpuInfo.model,
      cores: currCpu.cores.length || os.cpus().length,
      usagePct: Number(totalCpuPct.toFixed(1)),
      perCorePct,
      avgMhz: cpuInfo.avgMhz,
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
