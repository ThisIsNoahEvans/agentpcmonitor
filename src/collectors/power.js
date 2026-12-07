// CPU package power from RAPL (/sys/class/powercap/intel-rapl*; AMD Zen exposes the same
// interface). energy_uj is a cumulative counter in microjoules, so watts come from the
// delta between two samples. Many kernels make energy_uj root-only (CVE-2020-8694);
// unreadable domains are skipped and reported via `hint`. Never needs or uses sudo.
import fs from 'node:fs';
import path from 'node:path';

const POWERCAP_DIR = process.env.POWERCAP_DIR || '/sys/class/powercap';
export const RAPL_HINT =
  'CPU power needs read access to /sys/class/powercap/intel-rapl*/energy_uj (root-only on most kernels). See README "Power draw".';

function readNum(file) {
  try {
    const n = Number(fs.readFileSync(file, 'utf8').trim());
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return null;
  }
}

// Top-level package domains only (intel-rapl:0, intel-rapl:1 ...); subdomains such as
// core/uncore (intel-rapl:0:0) are already included in the package figure.
export function discoverRaplDomains(dir = POWERCAP_DIR) {
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return entries
    .filter((e) => /^intel-rapl(-mmio)?:\d+$/.test(e) && !e.includes('mmio'))
    .sort()
    .map((e) => {
      const base = path.join(dir, e);
      return { id: e, base, name: readText(path.join(base, 'name')) || e };
    })
    .filter((d) => d.name.startsWith('package') || d.name === d.id);
}

// Watts between two counter readings. Returns null for a first/invalid sample.
// A counter that went backwards wrapped at maxUj; without a known range we skip it.
export function wattsFromCounter(prevUj, curUj, dtMs, maxUj) {
  if (!Number.isFinite(prevUj) || !Number.isFinite(curUj) || !(dtMs > 0)) return null;
  let delta = curUj - prevUj;
  if (delta < 0) {
    if (!(maxUj > 0) || prevUj > maxUj) return null;
    delta += maxUj;
  }
  const w = delta / 1e6 / (dtMs / 1000);
  return Number(w.toFixed(1));
}

export function createRaplSampler({ dir = POWERCAP_DIR, now = Date.now } = {}) {
  let domains = null;
  const last = new Map(); // id -> { uj, t }
  return function sample() {
    if (domains === null) domains = discoverRaplDomains(dir);
    if (!domains.length) return { available: false, reason: 'unsupported' };
    const t = now();
    let total = null;
    let unreadable = 0;
    for (const d of domains) {
      const uj = readNum(path.join(d.base, 'energy_uj'));
      if (uj === null) {
        unreadable++;
        continue;
      }
      const prev = last.get(d.id);
      last.set(d.id, { uj, t });
      if (!prev) continue;
      const w = wattsFromCounter(prev.uj, uj, t - prev.t, readNum(path.join(d.base, 'max_energy_range_uj')));
      if (w !== null) total = (total ?? 0) + w;
    }
    if (unreadable === domains.length) return { available: false, reason: 'unreadable', hint: RAPL_HINT };
    return { available: true, watts: total === null ? null : Number(total.toFixed(1)) };
  };
}

const defaultSampler = createRaplSampler();
export const collectCpuPower = () => defaultSampler();
