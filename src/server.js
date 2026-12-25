import { createRedeemer } from './actions/resets.js';
import './env.js';
import { dispatch, versions } from './mcp/server.js';
import { createFleet } from './collectors/pcs.js';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { collectDocker, refreshDockerDf } from './collectors/docker.js';
import { collectHardware, setHardwareMode, stopHardware } from './collectors/hardware.js';
import { collectProviderLimits, refreshProviderLimits } from './collectors/limits.js';
import { collectCpuPower } from './collectors/power.js';
import { collectUsage } from './collectors/usage.js';
import { collectProcesses } from './collectors/processes.js';
import { scanProcesses } from './collectors/procScan.js';
import { getProviderAccounts } from './collectors/providers.js';
import { collectRunners, getDiscoveredRunnerUnits, invalidateRunnerWorkSizes } from './collectors/runners.js';
import { collectSmart } from './collectors/smart.js';
import { collectStorage, refreshStorageBreakdown, runSafeCleanup, setOnCleanupHook } from './collectors/storage.js';
import { collectSystem } from './collectors/system.js';
import { queryUserUnits } from './collectors/systemdUnits.js';
import { annotateAgentHealth } from './collectors/agentHealth.js';
import { collectT3 } from './collectors/t3.js';
import { collectWorktrees } from './collectors/worktrees.js';
import { getTimeline, recordLoad } from './collectors/timeline.js';
import { createHistory, METRICS, RANGES } from './history/store.js';
import { createIsolator } from './isolate.js';
import { createTracker } from './forecast/tracker.js';
import { createActions } from './actions/index.js';
import { isAlive, procInfo, pruneDockerBuilderCache, restartUserUnit, signal, unitMainPid } from './actions/system.js';
import { createNotifier } from './notify/index.js';
import { DATA_DIR } from './notify/store.js';
import { createTransport } from './transport/index.js';
import { FLEET_NAMES } from './transport/extensions.js';
import { expandHome } from './env.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const ICON_PATH = path.resolve(__dirname, '../assets/icon.svg');

const PORT = Number(process.env.PORT) || 3780;
const HOST = process.env.HOST || '127.0.0.1';
const T3_SERVICE_NAME = process.env.T3_SERVICE_NAME || 't3code.service';
const ACTIVE_POLL_MS = 2_000;
const IDLE_POLL_MS = 10_000;
const IDLE_GRACE_MS = 15_000;
const MAX_HISTORY = 90;
const MAX_SSE_CLIENTS = 64;
const SHUTDOWN_FORCE_MS = 5_000;
const FLEET_BACKGROUND_MS = 60_000; // peers and fleet modules keep a slow pace with no viewer
const isolate = createIsolator();
const fleet = createFleet(process.env.APM_SSH_PCS);

// Optional native TLS (APM_TLS_CERT + APM_TLS_KEY). Otherwise terminate TLS in a proxy.
const TLS_CERT = expandHome(process.env.APM_TLS_CERT);
const TLS_KEY = expandHome(process.env.APM_TLS_KEY);
if (Boolean(TLS_CERT) !== Boolean(TLS_KEY)) {
  console.error('APM_TLS_CERT and APM_TLS_KEY must be set together');
  process.exit(1);
}
const tlsOptions = TLS_CERT ? { cert: await fs.readFile(TLS_CERT), key: await fs.readFile(TLS_KEY) } : null;

const history = [];
let latestSnapshot = null;
const sseClients = new Set();
let pendingSseClients = 0;
let activeMode = false;
let idleSince = Date.now();
let pollTimer = null;
let sampleInFlight = null;
let lastActiveSampleAt = 0;

// Section revisions for delta SSE ticks (avoids re-serializing and re-rendering unchanged sections)
const DELTA_SECTIONS = ['pcs', 'limits', 'runners', 't3', 'processes', 'storage', 'docker'];
// Large per-PC module data (pc.extensions) and snapshot.fleet are sent per item, only when changed:
// tick.pcs entries carry no extensions; tick.pcExtensions = { pcId: extensions|null } for changed PCs;
// tick.fleet = { NAME: value } for changed modules. Full snapshots (init, /api/stats) include everything.
const pcExtensionJson = new Map();
const fleetJson = new Map();
let lastFleetActiveAt = 0;
const sectionJson = Object.fromEntries(DELTA_SECTIONS.map((k) => [k, '']));
const sectionRevs = Object.fromEntries(DELTA_SECTIONS.map((k) => [k, 0]));
let lastFilesystemsJson = '';

function sectionPayloadForDiff(snapshot, key) {
  if (key === 'storage') {
    // Filesystems change frequently by a few KB and are rendered in-place in the Hero card;
    // track breakdown + scanning separately so the 11-directory breakdown is only sent when it changes.
    return {
      breakdown: snapshot.storage.breakdown,
      breakdownUpdatedAt: snapshot.storage.breakdownUpdatedAt,
      scanning: snapshot.storage.scanning,
      smart: snapshot.storage.smart,
    };
  }
  if (key === 'pcs') {
    return (snapshot.pcs || []).map(({ extensions, ...pc }) => pc);
  }
  if (key === 'processes') {
    // The dashboard only renders the top 6 processes; cap SSE ticks at 8 while /api/stats keeps all 15.
    return {
      totalCount: snapshot.processes.totalCount,
      topCpu: snapshot.processes.topCpu.slice(0, 15),
      topMem: snapshot.processes.topMem.slice(0, 15),
    };
  }
  return snapshot[key];
}

setOnCleanupHook(invalidateRunnerWorkSizes);

// Opt-in machine actions (APM_ENABLE_ACTIONS=1); every request is refused otherwise.
const actions = createActions({
  host: HOST,
  dataDir: DATA_DIR,
  uid: process.getuid?.(),
  selfPid: process.pid,
  parentPid: process.ppid,
  listProcesses: () => [...(latestSnapshot?.processes.topCpu || []), ...(latestSnapshot?.processes.topMem || [])],
  protectedPids: async () => [await unitMainPid(T3_SERVICE_NAME)].filter(Boolean),
  procInfo,
  signal,
  isAlive,
  listRunnerUnits: getDiscoveredRunnerUnits,
  restartUnit: restartUserUnit,
  runCleanup: runSafeCleanup,
  pruneDocker: async () => {
    const out = await pruneDockerBuilderCache();
    refreshDockerDf(true);
    return out;
  },
});

function broadcastSse(eventName, dataObj) {
  if (!sseClients.size) return;
  const payload = `event: ${eventName}\ndata: ${JSON.stringify(dataObj)}\n\n`;
  for (const res of sseClients) {
    // Revoked keys, rotated sessions and expired sign-ins end open streams.
    if (transport && !transport.stillValid(res.apmIdentity)) {
      sseClients.delete(res);
      try { res.end(); } catch {}
      continue;
    }
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

function diffPerItem(store, entries) {
  let changed = null;
  const seen = new Set();
  for (const [key, value] of entries) {
    seen.add(key);
    const json = JSON.stringify(value ?? null);
    if (store.get(key) !== json) {
      store.set(key, json);
      (changed ||= {})[key] = value ?? null;
    }
  }
  for (const key of [...store.keys()]) {
    if (!seen.has(key)) {
      store.delete(key);
      (changed ||= {})[key] = null;
    }
  }
  return changed;
}

const pcExtensionEntries = (snapshot) => (snapshot.pcs || []).map((pc) => [pc.id, pc.extensions]);
const fleetEntries = (snapshot) => Object.entries(snapshot.fleet || {});

const metricsHistory = createHistory({ dir: path.join(DATA_DIR, 'history') });
const historyEnabled = process.env.APM_HISTORY !== 'off';
if (historyEnabled) await metricsHistory.load().catch((err) => console.error('[history] load failed:', err.message));

const forecastTracker = await createTracker();

const notifier = await createNotifier({
  onAlerts(payload) {
    broadcastSse('alerts', payload);
  },
});

// Dashboard sign-in, roles, companion PCs and optional src/fleet/NAME.js modules.
let transport = null;
try {
  transport = await createTransport({
    dataDir: DATA_DIR,
    host: HOST,
    tls: Boolean(tlsOptions),
    sendJson: (req, res, status, obj) => sendJson(req, res, status, obj),
    readJsonBody: (req, limit) => readJsonBody(req, limit),
    getSnapshot: () => latestSnapshot,
    fleetDir: expandHome(process.env.APM_FLEET_DIR) || undefined, // tests point this at fixtures
  });
} catch (err) {
  console.error(`[auth] ${err.message}`);
  process.exit(1);
}

function extractCpuTemp(sensors) {
  if (!Array.isArray(sensors)) return null;
  const tctl = sensors.find((s) => s.chip === 'CPU' && s.label === 'Tctl');
  if (tctl) return tctl.tempC;
  const anyCpu = sensors.find((s) => s.chip === 'CPU');
  return anyCpu ? anyCpu.tempC : null;
}

function isActiveNow() {
  if (sseClients.size > 0 || pendingSseClients > 0) return true;
  return Date.now() - idleSince < IDLE_GRACE_MS;
}

function updateActiveState() {
  const nextActive = isActiveNow();
  if (nextActive !== activeMode) {
    activeMode = nextActive;
    setHardwareMode(activeMode);
  }
  return activeMode;
}

async function sampleOnce({ forceActive = false } = {}) {
  if (sampleInFlight) return sampleInFlight;

  sampleInFlight = (async () => {
    const active = forceActive || updateActiveState();
    const runnerUnits = await getDiscoveredRunnerUnits();
    const allUnits = [T3_SERVICE_NAME, ...runnerUnits];

    // Single native /proc scan (active mode only — no alert rule needs top processes)
    // + single batched `systemctl --user show` for t3code and all runners
    const [unitMap, accounts] = await Promise.all([
      queryUserUnits(allUnits, { maxAgeMs: active ? 4_000 : 15_000 }),
      active ? getProviderAccounts() : Promise.resolve([]),
    ]);
    const procScan = active ? scanProcesses({ limit: 15, accounts }) : null;

    // Each collector is isolated: a failure reuses its last good value instead of losing the tick.
    const [system, hardware, t3, runners, docker, processes, storage] = await Promise.all([
      isolate.run('system', () => collectSystem({ active })),
      isolate.run('hardware', () => collectHardware()),
      isolate.run('t3', () => collectT3({ procScan, unitMap, accounts, active })),
      isolate.run('runners', () => collectRunners({ procScan, unitMap, active })),
      isolate.run('docker', () => collectDocker({ active })),
      isolate.run('processes', () => collectProcesses(15, { procScan, skipScan: !active })),
      isolate.run('storage', () => collectStorage({ active })),
    ]);
    await annotateAgentHealth(t3, { active }).catch((err) => console.error('[agent health]', err.message));
    hardware.power = isolate.runSync('power', () => collectCpuPower(), null);
    const limits = isolate.runSync('limits', () => collectProviderLimits(), null);
    const usage = isolate.runSync('usage', () => collectUsage(), { projects: [], total: null, dailyTotals: [] }); // cached; refreshes in the background

    const ts = Date.now();
    if (active) lastActiveSampleAt = ts;

    storage.smart = isolate.runSync('smart', () => collectSmart(), null);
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
      usage,
      processes,
      storage,
    };

    // Peers keep a slow background pace with no viewer, so history and alerts stay current.
    const fleetActive = active || ts - lastFleetActiveAt >= FLEET_BACKGROUND_MS;
    if (fleetActive) lastFleetActiveAt = ts;
    snapshot.pcs = transport.decoratePcs(snapshot, isolate.runSync('pcs', () => fleet(snapshot, fleetActive), []));
    snapshot.fleet = await transport.sampleFleet(snapshot, ts).catch((err) => {
      console.error('[fleet]', err.message);
      return latestSnapshot?.fleet ?? {};
    });
    try {
      forecastTracker.observe(snapshot, ts);
      snapshot.forecasts = forecastTracker.forecasts(ts);
    } catch (err) {
      console.error('[forecast error]', err.message);
      snapshot.forecasts = latestSnapshot?.forecasts ?? {};
    }
    latestSnapshot = snapshot;
    recordLoad(snapshot);
    notifier.observe(snapshot).catch((err) => console.error('[alert error]', err.message));

    const point = {
      ts,
      cpuPct: system.cpu.usagePct,
      memPct: Number(system.memory.usedPct.toFixed(1)),
      swapPct: Number(system.memory.swapPct.toFixed(1)),
      gpuPct: hardware.gpu?.available ? (hardware.gpu.utilPct ?? 0) : 0,
      gpuTempC: hardware.gpu?.available ? hardware.gpu.tempC : null,
      gpuW: hardware.gpu?.available ? hardware.gpu.powerDrawW : null,
      cpuW: hardware.power?.watts ?? null,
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

    if (historyEnabled) {
      const gpu = hardware.gpu?.available ? hardware.gpu : null;
      metricsHistory.record({
        cpu: point.cpuPct,
        mem: point.memPct,
        swap: point.swapPct,
        gpu: gpu ? (gpu.utilPct ?? 0) : null,
        gpuMem: gpu?.memTotalMB ? (gpu.memUsedMB / gpu.memTotalMB) * 100 : null,
        gpuTemp: point.gpuTempC,
        cpuTemp: cpuTempC,
        disk: point.rootDiskPct,
        rx: point.rxBps,
        tx: point.txBps,
        diskRead: point.diskReadBps,
        diskWrite: point.diskWriteBps,
        agents: point.agents,
      }, ts);
    }

    history.push(point);
    if (history.length > MAX_HISTORY) history.shift();

    // Skip all SSE serialization work when no browser is connected
    if (sseClients.size > 0) {
      const delta = {
        ts,
        point,
        system,
        hardware,
        revs: null,
      };
      const fsJson = JSON.stringify(snapshot.storage.filesystems);
      if (fsJson !== lastFilesystemsJson) {
        lastFilesystemsJson = fsJson;
        delta.filesystems = snapshot.storage.filesystems;
      }
      for (let i = 0; i < DELTA_SECTIONS.length; i++) {
        const key = DELTA_SECTIONS[i];
        const value = sectionPayloadForDiff(snapshot, key);
        const json = JSON.stringify(value);
        if (json !== sectionJson[key]) {
          sectionJson[key] = json;
          sectionRevs[key] += 1;
          delta[key] = value;
        }
      }
      const pcExtensions = diffPerItem(pcExtensionJson, pcExtensionEntries(snapshot));
      if (pcExtensions) delta.pcExtensions = pcExtensions;
      const fleetDelta = diffPerItem(fleetJson, fleetEntries(snapshot));
      if (fleetDelta) delta.fleet = fleetDelta;
      delta.revs = { ...sectionRevs };
      broadcastSse('tick', delta);
    }

    return snapshot;
  })();

  try {
    return await sampleInFlight;
  } finally {
    sampleInFlight = null;
  }
}

function scheduleNextPoll(delayMs) {
  if (pollTimer) clearTimeout(pollTimer);
  const wait = delayMs ?? (isActiveNow() ? ACTIVE_POLL_MS : IDLE_POLL_MS);
  pollTimer = setTimeout(async () => {
    pollTimer = null;
    try {
      await sampleOnce();
    } catch (err) {
      console.error('[poll error]', err.message);
    } finally {
      scheduleNextPoll();
    }
  }, wait);
}

/* ---------- Pre-compressed, ETag-cached static assets ---------- */

const MIME = {
  '.woff2': 'font/woff2',
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

const COMPRESSIBLE = new Set(['.html', '.css', '.js', '.svg', '.json', '.webmanifest']);

const STATIC_FILES = new Map([
  ['/', path.join(PUBLIC_DIR, 'index.html')],
  ['/style.css', path.join(PUBLIC_DIR, 'style.css')],
  ['/pcs.js', path.join(PUBLIC_DIR, 'pcs.js')],
  ['/mona-sans.woff2', path.join(PUBLIC_DIR, 'mona-sans.woff2')],
  ['/geist-mono.woff2', path.join(PUBLIC_DIR, 'geist-mono.woff2')],
  ['/app.js', path.join(PUBLIC_DIR, 'app.js')],
  ['/fmt.js', path.join(PUBLIC_DIR, 'fmt.js')],
  ['/prefs.js', path.join(PUBLIC_DIR, 'prefs.js')],
  ['/charts.js', path.join(PUBLIC_DIR, 'charts.js')],
  ['/alerts.js', path.join(PUBLIC_DIR, 'alerts.js')],
  ['/worktrees.js', path.join(PUBLIC_DIR, 'worktrees.js')],
  ['/timeline.js', path.join(PUBLIC_DIR, 'timeline.js')],
  ['/history.js', path.join(PUBLIC_DIR, 'history.js')],
  ['/forecast.js', path.join(PUBLIC_DIR, 'forecast.js')],
  ['/actions.js', path.join(PUBLIC_DIR, 'actions.js')],
  ['/usage.js', path.join(PUBLIC_DIR, 'usage.js')],
  ['/tabs.js', path.join(PUBLIC_DIR, 'tabs.js')],
  ['/customize.js', path.join(PUBLIC_DIR, 'customize.js')],
  ['/sw.js', path.join(PUBLIC_DIR, 'sw.js')],
  ['/manifest.webmanifest', path.join(PUBLIC_DIR, 'manifest.webmanifest')],
  ['/icon.svg', ICON_PATH],
  ['/icons/apple-touch-icon.png', path.join(PUBLIC_DIR, 'icons', 'apple-touch-icon.png')],
  ['/icons/icon-192.png', path.join(PUBLIC_DIR, 'icons', 'icon-192.png')],
  ['/icons/icon-512.png', path.join(PUBLIC_DIR, 'icons', 'icon-512.png')],
  // Optional fleet feature UIs, imported by app.js as /fleet-NAME.js (a missing file is a 404 it tolerates).
  ...FLEET_NAMES.map((name) => [`/fleet-${name}.js`, path.join(PUBLIC_DIR, `fleet-${name}.js`)]),
]);

const assetCache = new Map(); // pathname -> { raw, gzip, etag, mime, cacheControl }

async function loadStaticAsset(pathname) {
  const cached = assetCache.get(pathname);
  if (cached) return cached;
  const filePath = STATIC_FILES.get(pathname);
  if (!filePath) return null;
  try {
    const raw = await fs.readFile(filePath);
    const ext = path.extname(filePath);
    const etag = `W/"${crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16)}"`;
    const gzip = COMPRESSIBLE.has(ext) ? zlib.gzipSync(raw, { level: 9 }) : null;
    const isIcon = pathname.startsWith('/icons/') || pathname === '/icon.svg';
    const entry = {
      raw,
      gzip,
      etag,
      mime: MIME[ext] || 'application/octet-stream',
      cacheControl: isIcon ? 'public, max-age=86400' : 'no-cache',
    };
    assetCache.set(pathname, entry);
    return entry;
  } catch {
    return null;
  }
}

// Pre-warm static assets in memory at startup so first HTTP requests hit RAM immediately
await Promise.all([...STATIC_FILES.keys()].map(loadStaticAsset));

function acceptsGzip(req) {
  const ae = req.headers['accept-encoding'];
  return typeof ae === 'string' && ae.includes('gzip');
}

async function serveStatic(req, res, pathname, headOnly = false) {
  const asset = await loadStaticAsset(pathname);
  if (!asset) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
    return;
  }
  const hasVersion = req.url?.includes('?v=');
  const cacheControl = hasVersion ? 'public, max-age=3600, stale-while-revalidate=60' : asset.cacheControl;
  if (req.headers['if-none-match'] === asset.etag) {
    res.writeHead(304, { ETag: asset.etag, 'Cache-Control': cacheControl });
    res.end();
    return;
  }
  const useGzip = Boolean(asset.gzip) && acceptsGzip(req);
  const body = useGzip ? asset.gzip : asset.raw;
  const headers = {
    'Content-Type': asset.mime,
    'Content-Length': body.length,
    ETag: asset.etag,
    'Cache-Control': cacheControl,
  };
  if (asset.gzip) headers.Vary = 'Accept-Encoding';
  if (useGzip) headers['Content-Encoding'] = 'gzip';
  res.writeHead(200, headers);
  res.end(headOnly ? undefined : body);
}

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

const gzipAsync = promisify(zlib.gzip);

async function encodeJson(req, obj) {
  const raw = Buffer.from(JSON.stringify(obj));
  return { raw, gz: raw.length >= 1024 && acceptsGzip(req) ? await gzipAsync(raw, { level: 6 }) : null };
}

function writeJson(res, status, { raw, gz }) {
  const body = gz || raw;
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  };
  if (gz) {
    headers['Content-Encoding'] = 'gzip';
    headers.Vary = 'Accept-Encoding';
  }
  res.writeHead(status, headers);
  res.end(body);
}

async function sendJson(req, res, status, obj) {
  writeJson(res, status, await encodeJson(req, obj));
}

// Serialise + gzip once per cache key (e.g. snapshot revision) and share it across requests.
const jsonCache = new Map(); // slot -> { key, raw, gzip: Promise<Buffer>|null }
async function sendJsonCached(req, res, slot, key, build) {
  let e = jsonCache.get(slot);
  if (!e || e.key !== key) {
    const raw = Buffer.from(JSON.stringify(build()));
    e = { key, raw, gzip: raw.length >= 1024 ? gzipAsync(raw, { level: 6 }) : null };
    jsonCache.set(slot, e);
  }
  const gz = e.gzip && acceptsGzip(req) ? await e.gzip : null;
  writeJson(res, 200, { raw: e.raw, gz });
}

async function ensureFreshSnapshot(needActive = false) {
  if (!latestSnapshot || (needActive && Date.now() - lastActiveSampleAt > 5_000)) {
    await sampleOnce({ forceActive: needActive });
  }
}

const redeemReset = createRedeemer({ notify: alert => {
  notifier.publish([alert]);
  refreshProviderLimits(true).catch(() => {});
} });

const mcpSources = {
  async snapshot() {
    await ensureFreshSnapshot(true);
    return latestSnapshot;
  },
  history: (metric, range) => metricsHistory.query(metric, range),
  timeline: days => getTimeline(days * 86_400_000),
  worktrees: collectWorktrees,
  alerts: async () => (await notifier.handle('GET', '/api/alerts'))[1],
};

async function handleMcp(req, res) {
  if (req.apmIdentity?.via !== 'bearer') {
    res.setHeader('WWW-Authenticate', 'Bearer');
    return sendJson(req, res, 401, { error: 'Dashboard bearer key required' });
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'POST' });
    return res.end();
  }
  const version = req.headers['mcp-protocol-version'];
  if (version && !versions.includes(version)) return sendJson(req, res, 400, { error: 'Unsupported MCP version' });
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    return sendJson(req, res, 415, { error: 'Send JSON' });
  }
  let message;
  try {
    message = await readJsonBody(req);
  } catch {
    return sendJson(req, res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON or body too large' } });
  }
  const reply = await dispatch(message, req.apmIdentity.role === 'reset' ? {
    ...mcpSources, redeem: args => redeemReset(args, req.apmIdentity.keyId),
  } : mcpSources);
  if (!reply) {
    res.writeHead(202);
    return res.end();
  }
  return sendJson(req, res, reply.error?.code === -32600 ? 400 : 200, reply);
}

async function handleRequest(req, res) {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;
  const isGetOrHead = req.method === 'GET' || req.method === 'HEAD';
  const headOnly = req.method === 'HEAD';

  // Sign-in, role and same-origin checks for everything (see src/transport/guard.js).
  if (transport.gate(req, res, url)) return;
  if (pathname === '/mcp') return handleMcp(req, res);

  if (isGetOrHead && STATIC_FILES.has(pathname)) {
    return serveStatic(req, res, pathname, headOnly);
  }

  if (await transport.handle(req, res, url)) return;

  // Other sites must not drive the POST actions with your Access session.
  const fetchSite = req.headers['sec-fetch-site'];
  if (req.method === 'POST' && fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return sendJson(req, res, 403, { ok: false, error: 'Cross-site request refused' });
  }

  if (pathname === '/api/alerts' || pathname.startsWith('/api/push/')) {
    let reply;
    try {
      const body = req.method === 'POST' ? await readJsonBody(req) : null;
      reply = await notifier.handle(req.method, pathname, body, req.headers.origin);
    } catch (err) {
      return sendJson(req, res, 400, { ok: false, error: err.message });
    }
    if (reply) return sendJson(req, res, ...reply);
  }

  if (req.method === 'GET' && pathname === '/api/actions') {
    return sendJson(req, res, 200, actions.describe({ headers: req.headers }));
  }

  if (req.method === 'POST' && pathname.startsWith('/api/actions/')) {
    let body = null;
    try {
      body = await readJsonBody(req);
    } catch {
      body = null;
    }
    const [status, payload] = await actions.handle(pathname.slice('/api/actions/'.length), body, {
      headers: req.headers,
      remoteAddress: req.socket?.remoteAddress,
    });
    return sendJson(req, res, status, payload);
  }

  if (req.method === 'GET' && pathname === '/api/health') {
    // Public for liveness checks; details only for signed-in viewers.
    if (!req.apmIdentity) return sendJson(req, res, 200, { ok: true });
    return sendJson(req, res, 200, { ok: true, uptimeSec: Math.floor(process.uptime()) });
  }

  if (req.method === 'GET' && pathname === '/api/stats') {
    await ensureFreshSnapshot(true);
    const snap = latestSnapshot;
    return sendJsonCached(req, res, 'stats', `${snap.ts}:${DELTA_SECTIONS.map((k) => sectionRevs[k]).join(',')}`, () => ({ snapshot: snap, history, revs: { ...sectionRevs } }));
  }

  if (req.method === 'GET' && pathname === '/api/worktrees') {
    return sendJson(req, res, 200, await collectWorktrees());
  }

  if (req.method === 'GET' && pathname === '/api/timeline') {
    const range = url.searchParams.get('range') === '7d' ? 7 * 86_400_000 : 86_400_000;
    return sendJson(req, res, 200, await getTimeline(range));
  }

  if (req.method === 'GET' && pathname === '/api/history') {
    try {
      const metric = url.searchParams.get('metric') || '';
      const range = url.searchParams.get('range') || '1h';
      return sendJson(req, res, 200, { ...metricsHistory.query(metric, range), metrics: METRICS, ranges: Object.keys(RANGES) });
    } catch (err) {
      return sendJson(req, res, 400, { error: err.message });
    }
  }

  if (req.method === 'GET' && pathname === '/api/forecasts') {
    await ensureFreshSnapshot(false);
    return sendJson(req, res, 200, latestSnapshot.forecasts);
  }

  if (req.method === 'GET' && pathname === '/api/runners') {
    await ensureFreshSnapshot(true);
    return sendJson(req, res, 200, latestSnapshot.runners);
  }

  if (req.method === 'GET' && pathname === '/api/docker') {
    await ensureFreshSnapshot(false);
    return sendJson(req, res, 200, latestSnapshot.docker);
  }

  if (req.method === 'GET' && pathname === '/api/limits') {
    await ensureFreshSnapshot(false);
    return sendJson(req, res, 200, latestSnapshot.limits);
  }

  if (req.method === 'GET' && pathname === '/api/usage') {
    return sendJson(req, res, 200, collectUsage());
  }

  if (req.method === 'POST' && pathname === '/api/limits/redeem') {
    const identity = req.apmIdentity;
    if (identity?.role !== 'admin' || identity.via === 'off') return sendJson(req, res, 403, { error: 'Sign in as admin' });
    let body;
    try { body = await readJsonBody(req); } catch { return sendJson(req, res, 400, { error: 'Invalid JSON' }); }
    const outcome = await redeemReset(body || {}, identity.keyId).catch(() => 'unknown');
    return sendJson(req, res, outcome === 'reset' ? 200 : 409, { outcome });
  }

  if (req.method === 'POST' && pathname === '/api/limits/refresh') {
    try {
      const limits = await refreshProviderLimits(true);
      return sendJson(req, res, 200, { ok: true, limits });
    } catch (err) {
      return sendJson(req, res, 500, { ok: false, error: err.message });
    }
  }

  if (req.method === 'GET' && pathname === '/api/stream') {
    if (sseClients.size + pendingSseClients >= MAX_SSE_CLIENTS) {
      return sendJson(req, res, 503, { error: 'Too many streams' });
    }
    req.socket?.setNoDelay?.(true);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');

    const wasEmpty = sseClients.size === 0 && pendingSseClients === 0;
    pendingSseClients += 1;
    let closed = false;
    req.on('close', () => {
      closed = true;
      sseClients.delete(res);
      if (sseClients.size === 0 && pendingSseClients === 0) {
        idleSince = Date.now();
      }
    });

    try {
      // If waking from idle, grab a fresh active sample (~5ms) before sending init
      if (wasEmpty && Date.now() - lastActiveSampleAt > ACTIVE_POLL_MS) {
        updateActiveState();
        await sampleOnce({ forceActive: true }).catch(() => {});
        scheduleNextPoll(ACTIVE_POLL_MS);
      } else if (wasEmpty) {
        updateActiveState();
        scheduleNextPoll(ACTIVE_POLL_MS);
      }

      if (!closed && latestSnapshot) {
        // Ensure sectionJson/revs match latestSnapshot before delta ticks begin
        lastFilesystemsJson = JSON.stringify(latestSnapshot.storage.filesystems);
        diffPerItem(pcExtensionJson, pcExtensionEntries(latestSnapshot));
        diffPerItem(fleetJson, fleetEntries(latestSnapshot));
        for (let i = 0; i < DELTA_SECTIONS.length; i++) {
          const key = DELTA_SECTIONS[i];
          const json = JSON.stringify(sectionPayloadForDiff(latestSnapshot, key));
          if (json !== sectionJson[key]) {
            sectionJson[key] = json;
            sectionRevs[key] += 1;
          }
        }
        res.write(
          `event: init\ndata: ${JSON.stringify({ snapshot: latestSnapshot, history, revs: { ...sectionRevs } })}\n\n`
        );
      }
      if (!closed) {
        res.apmIdentity = req.apmIdentity;
        sseClients.add(res);
      }
    } finally {
      pendingSseClients -= 1;
      if (sseClients.size === 0 && pendingSseClients === 0) {
        idleSince = Date.now();
      }
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/storage/refresh') {
    try {
      invalidateRunnerWorkSizes();
      refreshDockerDf(true);
      const breakdown = await refreshStorageBreakdown({ priority: 'high' });
      return sendJson(req, res, 200, { ok: true, breakdown });
    } catch (err) {
      return sendJson(req, res, 500, { ok: false, error: err.message });
    }
  }

  if (req.method === 'POST' && pathname === '/api/storage/cleanup') {
    try {
      const dryRun = url.searchParams.get('dry') === '1';
      const result = await runSafeCleanup(dryRun);
      return sendJson(req, res, 200, { ok: true, result });
    } catch (err) {
      return sendJson(req, res, 500, { ok: false, error: err.message });
    }
  }

  return sendJson(req, res, 404, { error: 'Not found' });
}

const server = (tlsOptions ? https.createServer.bind(null, tlsOptions) : http.createServer)((req, res) => {
  handleRequest(req, res).catch((err) => {
    console.error(`[request error] ${req.method} ${req.url}: ${err?.message || err}`);
    if (res.headersSent) {
      res.destroy();
      return;
    }
    try {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: 'Internal error' }));
    } catch { /* socket already gone */ }
  });
});

// SSE keepalive ping so proxies/Cloudflare Tunnel don't buffer or drop idle streams
const pingTimer = setInterval(() => {
  if (!sseClients.size) return;
  for (const res of sseClients) {
    if (!transport.stillValid(res.apmIdentity)) {
      sseClients.delete(res);
      try { res.end(); } catch {}
      continue;
    }
    try {
      res.write(': ping\n\n');
    } catch {
      sseClients.delete(res);
    }
  }
}, 25_000);
pingTimer.unref?.();

// Prime first two CPU samples quickly so initial delta is accurate; start in idle mode until a browser connects
setHardwareMode(false);
await collectSystem({ active: false });
await new Promise((r) => setTimeout(r, 200));
await sampleOnce({ forceActive: false });
scheduleNextPoll();

server.on('error', (err) => {
  console.error(`[server error] ${err.message}`);
  if (err.code === 'EADDRINUSE' || err.code === 'EACCES') process.exit(1);
});
process.on('unhandledRejection', (err) => console.error('[unhandled rejection]', err?.message || err));

server.listen(PORT, HOST, () => {
  console.log(`agentpcmonitor listening on ${tlsOptions ? 'https' : 'http'}://${HOST}:${PORT} (auth ${transport.mode()})`);
});

function shutdown() {
  if (pollTimer) clearTimeout(pollTimer);
  clearInterval(pingTimer);
  stopHardware();
  notifier.close?.();
  transport.close();
  for (const res of sseClients) {
    try {
      res.end();
    } catch {}
  }
  setTimeout(() => process.exit(0), SHUTDOWN_FORCE_MS).unref();
  server.closeIdleConnections?.();
  Promise.resolve(forecastTracker.save()).finally(() => server.close(() => process.exit(0)));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
