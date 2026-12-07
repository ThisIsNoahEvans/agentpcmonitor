// Docker collector communicating directly with /var/run/docker.sock over HTTP.
// Eliminates repeated Go CLI spawns (`docker ps` every 4s, `docker system df` every 30s).
import http from 'node:http';

const DOCKER_SOCKET = process.env.DOCKER_SOCKET || '/var/run/docker.sock';
const PS_ACTIVE_MS = 6_000;
const PS_IDLE_MS = 15_000;
const DF_ACTIVE_MS = 5 * 60_000;
const DF_IDLE_MS = 15 * 60_000;

let dfCache = { rows: [], updatedAt: 0, inFlight: false, error: null };
let psCache = {
  available: false,
  running: 0,
  total: 0,
  containers: [],
  problems: [],
  updatedAt: 0,
  inFlight: false,
  error: null,
};

function dockerRequest(apiPath, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath: DOCKER_SOCKET,
        path: apiPath,
        method: 'GET',
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(new Error(`Docker API HTTP ${res.statusCode}`));
          }
          try {
            resolve(JSON.parse(text));
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('Docker API timeout'));
    });
    req.on('error', reject);
    req.end();
  });
}

// Match Docker CLI decimal size formatting (e.g. 2.149GB, 512MB, 0B)
export function formatDockerSize(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '0B';
  const units = ['B', 'kB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = 0;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i += 1;
  }
  if (i === 0) return `${Math.round(v)}B`;
  const str = v >= 100 ? v.toFixed(1) : v >= 10 ? v.toFixed(2) : v.toFixed(3);
  return `${str.replace(/\.?0+$/, '')}${units[i]}`;
}

function formatReclaimable(reclaimableBytes, totalBytes) {
  const r = Number(reclaimableBytes) || 0;
  if (r <= 0) return '0B';
  const pct = totalBytes > 0 ? Math.floor((r / totalBytes) * 100) : 0;
  return `${formatDockerSize(r)} (${pct}%)`;
}

export function formatDockerDfPayload(df) {
  // Prefer modern Docker Engine `*Usage` summaries when present, with array fallbacks
  const images = Array.isArray(df.Images) ? df.Images : [];
  const containers = Array.isArray(df.Containers) ? df.Containers : [];
  const volumes = Array.isArray(df.Volumes) ? df.Volumes : [];
  const buildCache = Array.isArray(df.BuildCache) ? df.BuildCache : [];

  const imgTotal = df.ImageUsage?.TotalSize ?? df.LayersSize ?? 0;
  const imgReclaim = df.ImageUsage?.Reclaimable ?? 0;
  const imgCount = df.ImageUsage?.TotalCount ?? images.length;
  const imgActive = images.filter((i) => (i.Containers || 0) > 0).length;

  const ctrTotal =
    df.ContainerUsage?.TotalSize ?? containers.reduce((sum, c) => sum + (c.SizeRw || 0), 0);
  const ctrReclaim =
    df.ContainerUsage?.Reclaimable ??
    containers.filter((c) => c.State !== 'running').reduce((sum, c) => sum + (c.SizeRw || 0), 0);
  const ctrCount = df.ContainerUsage?.TotalCount ?? containers.length;
  const ctrActive = containers.filter((c) => c.State === 'running').length;

  const volTotal =
    df.VolumeUsage?.TotalSize ?? volumes.reduce((sum, v) => sum + (v.UsageData?.Size || 0), 0);
  const volReclaim =
    df.VolumeUsage?.Reclaimable ??
    volumes
      .filter((v) => (v.UsageData?.RefCount || 0) === 0)
      .reduce((sum, v) => sum + (v.UsageData?.Size || 0), 0);
  const volCount = df.VolumeUsage?.TotalCount ?? volumes.length;
  const volActive = volumes.filter((v) => (v.UsageData?.RefCount || 0) > 0).length;

  const bcTotal =
    df.BuildCacheUsage?.TotalSize ?? buildCache.reduce((sum, b) => sum + (b.Size || 0), 0);
  const bcReclaim =
    df.BuildCacheUsage?.Reclaimable ??
    buildCache.filter((b) => !b.InUse && !b.Shared).reduce((sum, b) => sum + (b.Size || 0), 0);
  const bcCount = df.BuildCacheUsage?.TotalCount ?? buildCache.length;
  const bcActive = buildCache.filter((b) => b.InUse).length;

  return [
    {
      type: 'Images',
      totalCount: imgCount,
      active: imgActive,
      size: formatDockerSize(imgTotal),
      reclaimable: formatReclaimable(imgReclaim, imgTotal),
    },
    {
      type: 'Containers',
      totalCount: ctrCount,
      active: ctrActive,
      size: formatDockerSize(ctrTotal),
      reclaimable: formatReclaimable(ctrReclaim, ctrTotal),
    },
    {
      type: 'Local Volumes',
      totalCount: volCount,
      active: volActive,
      size: formatDockerSize(volTotal),
      reclaimable: formatReclaimable(volReclaim, volTotal),
    },
    {
      type: 'Build Cache',
      totalCount: bcCount,
      active: bcActive,
      size: formatDockerSize(bcTotal),
      reclaimable: formatReclaimable(bcReclaim, bcTotal),
    },
  ];
}

function refreshDockerPs(minIntervalMs) {
  const now = Date.now();
  if (psCache.inFlight || now - psCache.updatedAt < minIntervalMs) return;
  psCache.inFlight = true;
  dockerRequest('/containers/json?all=1', 4000)
    .then((items) => {
      const list = Array.isArray(items) ? items : [];
      const containers = list.map((c) => ({
        id: (c.Id || '').slice(0, 12),
        name: ((c.Names && c.Names[0]) || '').replace(/^\//, ''),
        image: c.Image || '',
        state: c.State || '',
        status: c.Status || '',
      }));
      const running = containers.filter((c) => c.state === 'running').length;
      psCache = {
        available: true,
        running,
        total: containers.length,
        containers: containers.slice(0, 12),
        problems: containers.filter((c) => c.state === 'restarting' || c.status.includes('(unhealthy)')),
        updatedAt: Date.now(),
        inFlight: false,
        error: null,
      };
    })
    .catch((err) => {
      psCache = {
        ...psCache,
        available: false,
        updatedAt: Date.now(),
        inFlight: false,
        error: err.message,
      };
    });
}

export function refreshDockerDf(force = false, minIntervalMs = DF_ACTIVE_MS) {
  const now = Date.now();
  if (dfCache.inFlight) return;
  if (!force && now - dfCache.updatedAt < minIntervalMs) return;
  dfCache.inFlight = true;
  dockerRequest('/system/df', 10_000)
    .then((df) => {
      const rows = formatDockerDfPayload(df);
      dfCache = { rows, updatedAt: Date.now(), inFlight: false, error: null };
    })
    .catch((err) => {
      dfCache = { ...dfCache, updatedAt: Date.now(), inFlight: false, error: err.message };
    });
}

export async function collectDocker({ active = true } = {}) {
  refreshDockerPs(active ? PS_ACTIVE_MS : PS_IDLE_MS);
  // In idle mode, only refresh /system/df very infrequently (alerts don't use df)
  refreshDockerDf(false, active ? DF_ACTIVE_MS : DF_IDLE_MS);
  return {
    available: psCache.available,
    running: psCache.running,
    total: psCache.total,
    containers: psCache.containers,
    problems: psCache.problems || [],
    df: dfCache.rows,
    dfUpdatedAt: dfCache.updatedAt,
  };
}
