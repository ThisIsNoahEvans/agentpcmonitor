import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectDocker } from './collectors/docker.js';
import { collectHardware } from './collectors/hardware.js';
import { collectProviderLimits, refreshProviderLimits } from './collectors/limits.js';
import { collectProcesses } from './collectors/processes.js';
import { collectRunners } from './collectors/runners.js';
import { collectStorage, refreshStorageBreakdown, runSafeCleanup } from './collectors/storage.js';
import { collectSystem } from './collectors/system.js';
import { collectT3 } from './collectors/t3.js';
import { createNotifier } from './notify/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const ICON_PATH = path.resolve(__dirname, '../assets/icon.svg');

const PORT = Number(process.env.PORT) || 3780;
const HOST = process.env.HOST || '0.0.0.0';
const POLL_MS = 2000;
const MAX_HISTORY = 90;

const history = [];
let latestSnapshot = null;
const sseClients = new Set();
const notifier = await createNotifier();

function extractCpuTemp(sensors) {
  if (!Array.isArray(sensors)) return null;
  const tctl = sensors.find((s) => s.chip === 'CPU' && s.label === 'Tctl');
  if (tctl) return tctl.tempC;
  const anyCpu = sensors.find((s) => s.chip === 'CPU');
  return anyCpu ? anyCpu.tempC : null;
}

async function sampleOnce() {
  const [system, hardware, t3, runners, docker, processes, storage] = await Promise.all([
    collectSystem(),
    collectHardware(),
    collectT3(),
    collectRunners(),
    collectDocker(),
    collectProcesses(15),
    collectStorage(),
  ]);
  const limits = collectProviderLimits();

  const ts = Date.now();
  const rootFs = storage.filesystems.find((f) => f.mount === '/') || null;
  const cpuTempC = extractCpuTemp(hardware.sensors);

  const snapshot = {
    ts,
    system,
    hardware,
    t3,
    runners,
    docker,
    limits,
    processes,
    storage,
  };

  latestSnapshot = snapshot;
  notifier.observe(snapshot).catch((err) => console.error('[alert error]', err.message));

  const point = {
    ts,
    cpuPct: system.cpu.usagePct,
    memPct: Number(system.memory.usedPct.toFixed(1)),
    swapPct: Number(system.memory.swapPct.toFixed(1)),
    gpuPct: hardware.gpu?.available ? (hardware.gpu.utilPct ?? 0) : 0,
    gpuTempC: hardware.gpu?.available ? hardware.gpu.tempC : null,
    cpuTempC,
    rxBps: system.network.rxBytesPerSec,
    txBps: system.network.txBytesPerSec,
    diskReadBps: system.diskIo.readBytesPerSec,
    diskWriteBps: system.diskIo.writeBytesPerSec,
    agents: t3.agents.length,
    runnersBusy: runners.summary.busy,
    runnersTotal: runners.summary.total,
    rootDiskPct: rootFs ? rootFs.usedPct : null,
  };

  history.push(point);
  if (history.length > MAX_HISTORY) history.shift();

  const payload = `event: tick\ndata: ${JSON.stringify({ snapshot, point })}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

const STATIC_FILES = new Set([
  '/style.css',
  '/app.js',
  '/alerts.js',
  '/sw.js',
  '/manifest.webmanifest',
  '/icons/apple-touch-icon.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
]);

async function readJsonBody(req, limit = 16 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('Request body too large');
    chunks.push(chunk);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
}

async function serveFile(res, filePath, headOnly = false) {
  try {
    const data = await fs.readFile(filePath);
    const ext = path.extname(filePath);
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': 'no-store, must-revalidate',
    });
    res.end(headOnly ? undefined : data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  }
}

function sendJson(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;
  const isGetOrHead = req.method === 'GET' || req.method === 'HEAD';
  const headOnly = req.method === 'HEAD';

  if (isGetOrHead && pathname === '/') {
    return serveFile(res, path.join(PUBLIC_DIR, 'index.html'), headOnly);
  }
  if (isGetOrHead && STATIC_FILES.has(pathname)) {
    return serveFile(res, path.join(PUBLIC_DIR, pathname), headOnly);
  }
  if (isGetOrHead && pathname === '/icon.svg') {
    return serveFile(res, ICON_PATH, headOnly);
  }

  // Other sites must not drive the POST actions with your Access session.
  const fetchSite = req.headers['sec-fetch-site'];
  if (req.method === 'POST' && fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return sendJson(res, 403, { ok: false, error: 'Cross-site request refused' });
  }

  if (pathname === '/api/alerts' || pathname.startsWith('/api/push/')) {
    try {
      const body = req.method === 'POST' ? await readJsonBody(req) : null;
      const reply = await notifier.handle(req.method, pathname, body, req.headers.origin);
      if (reply) return sendJson(res, ...reply);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (req.method === 'GET' && pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, uptimeSec: Math.floor(process.uptime()) });
  }

  if (req.method === 'GET' && pathname === '/api/stats') {
    if (!latestSnapshot) await sampleOnce();
    return sendJson(res, 200, { snapshot: latestSnapshot, history });
  }

  if (req.method === 'GET' && pathname === '/api/runners') {
    if (!latestSnapshot) await sampleOnce();
    return sendJson(res, 200, latestSnapshot.runners);
  }

  if (req.method === 'GET' && pathname === '/api/docker') {
    if (!latestSnapshot) await sampleOnce();
    return sendJson(res, 200, latestSnapshot.docker);
  }

  if (req.method === 'GET' && pathname === '/api/limits') {
    if (!latestSnapshot) await sampleOnce();
    return sendJson(res, 200, latestSnapshot.limits);
  }

  if (req.method === 'POST' && pathname === '/api/limits/refresh') {
    try {
      const limits = await refreshProviderLimits(true);
      return sendJson(res, 200, { ok: true, limits });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message });
    }
  }

  if (req.method === 'GET' && pathname === '/api/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.write(': connected\n\n');
    if (latestSnapshot) {
      res.write(`event: init\ndata: ${JSON.stringify({ snapshot: latestSnapshot, history })}\n\n`);
    }
    sseClients.add(res);
    req.on('close', () => {
      sseClients.delete(res);
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/storage/refresh') {
    try {
      const breakdown = await refreshStorageBreakdown();
      return sendJson(res, 200, { ok: true, breakdown });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message });
    }
  }

  if (req.method === 'POST' && pathname === '/api/storage/cleanup') {
    try {
      const dryRun = url.searchParams.get('dry') === '1';
      const result = await runSafeCleanup(dryRun);
      return sendJson(res, 200, { ok: true, result });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message });
    }
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

// Prime first two CPU samples quickly so initial delta is accurate
await collectSystem();
await new Promise((r) => setTimeout(r, 250));
refreshStorageBreakdown().catch(() => {});
await sampleOnce();

const timer = setInterval(() => {
  sampleOnce().catch((err) => {
    console.error('[poll error]', err.message);
  });
}, POLL_MS);

server.listen(PORT, HOST, () => {
  console.log(`agentpcmonitor listening on http://${HOST}:${PORT}`);
});

function shutdown() {
  clearInterval(timer);
  for (const res of sseClients) {
    try {
      res.end();
    } catch {}
  }
  server.close(() => process.exit(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
