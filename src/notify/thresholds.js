// Editable alert thresholds, kept apart from the rule definitions. Rules ask
// `thresholdFor(key, defaults)` and get an override if one is set, otherwise
// the defaults they pass in, so new rules need no change here.
export const THRESHOLDS = [
  { id: 'mem', label: 'Memory used', unit: '%', high: 92, low: 85, min: 1, max: 100 },
  { id: 'swap', label: 'Swap used', unit: '%', high: 80, low: 65, min: 1, max: 100 },
  { id: 'cpu-load', label: 'CPU usage (15 min)', unit: '%', high: 95, low: 70, min: 1, max: 100 },
  { id: 'cpu-temp', label: 'CPU temperature', unit: '°C', high: 95, low: 85, min: 30, max: 125 },
  { id: 'temp', label: 'NVMe temperature', unit: '°C', high: 75, low: 65, min: 30, max: 125 },
  { id: 'gpu-temp', label: 'GPU temperature', unit: '°C', high: 85, low: 75, min: 30, max: 125 },
  { id: 'disk', label: 'Disk filling up', unit: '%', high: 90, low: 87, min: 1, max: 100 },
  { id: 'disk-critical', label: 'Disk almost full', unit: '%', high: 96, low: 93, min: 1, max: 100 },
];

let overrides = {};

// Rule keys look like `temp:nvme0` or `disk:/home`; the id is the part before the colon.
const idOf = (key) => String(key).split(':')[0];

export function thresholdFor(key, defaults) {
  const o = overrides[idOf(key)];
  return o ? { high: o.high, low: o.low } : defaults;
}

// Returns the cleaned overrides, or throws an Error whose message is for the user.
export function validateThresholds(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Thresholds must be an object');
  const out = {};
  for (const [id, v] of Object.entries(input)) {
    const def = THRESHOLDS.find((t) => t.id === id);
    if (!def) throw new Error(`Unknown threshold "${id}"`);
    const high = Number(v?.high);
    const low = Number(v?.low);
    if (!Number.isFinite(high) || !Number.isFinite(low)) throw new Error(`${def.label}: enter numbers`);
    if (high < def.min || high > def.max || low < def.min || low > def.max) {
      throw new Error(`${def.label}: values must be between ${def.min} and ${def.max}${def.unit}`);
    }
    if (low >= high) throw new Error(`${def.label}: the clear level must be below the alert level`);
    if (high !== def.high || low !== def.low) out[id] = { high, low };
  }
  return out;
}

export const setThresholdOverrides = (next) => { overrides = next || {}; };
export const getThresholdOverrides = () => overrides;
