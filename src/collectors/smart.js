// NVMe/SATA drive health via `smartctl -j` (optional; never uses sudo on its own).
// Polled rarely (default hourly) because SMART counters move slowly. Missing binary or
// missing permission is reported as a state with a setup hint, not as an error.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const SMARTCTL = process.env.APM_SMARTCTL || 'smartctl';
// Opt in when a sudoers rule allows `sudo -n smartctl` (see README).
const USE_SUDO = /^(1|true|yes)$/i.test(process.env.APM_SMARTCTL_SUDO || '');
const INTERVAL_MS = Math.max(5, Number(process.env.APM_SMART_INTERVAL_MIN) || 60) * 60_000;
const HISTORY_FILE = path.join(os.homedir(), '.cache', 'agentpcmonitor', 'smart-history.json');
const HISTORY_MS = 7 * 86_400_000;
const NVME_UNIT_BYTES = 512_000; // one "data unit" = 1000 x 512 bytes

const HINTS = {
  missing: 'smartctl is not installed. Install smartmontools (e.g. `sudo apt install smartmontools`) to see drive health.',
  denied: 'smartctl needs raw device access. Allow it with a sudoers rule and set APM_SMARTCTL_SUDO=1, or grant capabilities. See the README section "Drive health".',
  none: 'smartctl found no SMART-capable drives.',
};

const num = (v) => (Number.isFinite(v) ? v : null);

// Pure: one `smartctl -a -j` document -> normalized drive, or { error } when unreadable.
export function parseSmartctl(json) {
  const messages = json?.smartctl?.messages || [];
  const text = messages.map((m) => m.string).join(' ');
  if (!json?.device && !json?.nvme_smart_health_information_log && !json?.ata_smart_attributes) {
    return { error: /permission denied|operation not permitted/i.test(text) ? 'denied' : 'unreadable', detail: text };
  }
  const drive = {
    device: json.device?.name || 'unknown',
    type: json.device?.type || null,
    model: json.model_name || null,
    capacityBytes: num(json.user_capacity?.bytes),
    passed: json.smart_status?.passed ?? null,
    tempC: num(json.temperature?.current),
    powerOnHours: num(json.power_on_time?.hours),
    percentUsed: null, availableSpare: null, spareThreshold: null, criticalWarning: 0,
    bytesWritten: null, mediaErrors: null, errorLogEntries: null, reallocated: null, pending: null,
  };
  const n = json.nvme_smart_health_information_log;
  if (n) {
    drive.kind = 'nvme';
    drive.criticalWarning = n.critical_warning ?? 0;
    drive.tempC = num(n.temperature) ?? drive.tempC;
    drive.availableSpare = num(n.available_spare);
    drive.spareThreshold = num(n.available_spare_threshold);
    drive.percentUsed = num(n.percentage_used);
    drive.powerOnHours = num(n.power_on_hours) ?? drive.powerOnHours;
    drive.mediaErrors = num(n.media_errors);
    drive.errorLogEntries = num(n.num_err_log_entries);
    if (Number.isFinite(n.data_units_written)) drive.bytesWritten = n.data_units_written * NVME_UNIT_BYTES;
  } else {
    drive.kind = 'sata';
    const attrs = new Map((json.ata_smart_attributes?.table || []).map((a) => [a.id, a]));
    drive.reallocated = num(attrs.get(5)?.raw?.value);
    drive.pending = num(attrs.get(197)?.raw?.value);
    // Normalised wear indicators: 100 = new, falling as the drive wears (177 Samsung, 231/233 others).
    const wear = attrs.get(177) || attrs.get(231) || attrs.get(233);
    if (Number.isFinite(wear?.value) && wear.value <= 100) drive.percentUsed = 100 - wear.value;
    const lbas = attrs.get(241)?.raw?.value;
    if (Number.isFinite(lbas)) drive.bytesWritten = lbas * 512;
  }
  return drive;
}

// Pure: attach write rate and error growth from [{ts, bytes, errors}] samples (oldest first).
export function withTrend(drive, samples, now = Date.now()) {
  const recent = samples.filter((s) => now - s.ts <= HISTORY_MS);
  const first = recent[0];
  let writeBytesPerDay = null;
  if (first && Number.isFinite(drive.bytesWritten) && Number.isFinite(first.bytes) && now - first.ts >= 3_600_000) {
    writeBytesPerDay = Math.max(0, ((drive.bytesWritten - first.bytes) / (now - first.ts)) * 86_400_000);
  }
  const errors = errorTotal(drive);
  const errorsIncreased = first && Number.isFinite(first.errors) && Number.isFinite(errors) ? Math.max(0, errors - first.errors) : 0;
  return { ...drive, writeBytesPerDay, errorsIncreased };
}

export const errorTotal = (d) => (d.kind === 'nvme' ? d.mediaErrors : (d.reallocated ?? 0) + (d.pending ?? 0));

async function run(args) {
  const [cmd, argv] = USE_SUDO ? ['sudo', ['-n', SMARTCTL, ...args]] : [SMARTCTL, args];
  try {
    const { stdout } = await execFileAsync(cmd, argv, { timeout: 20_000, maxBuffer: 4 * 1024 * 1024 });
    return { stdout };
  } catch (err) {
    if (err.code === 'ENOENT') return { missing: true };
    // smartctl exits non-zero for many non-fatal reasons (bit-mask); JSON on stdout is still valid.
    if (err.stdout) return { stdout: err.stdout, stderr: err.stderr };
    return { stderr: err.stderr || err.message };
  }
}

const parseJson = (s) => { try { return JSON.parse(s); } catch { return null; } };

async function loadHistory() {
  try { return JSON.parse(await fs.readFile(HISTORY_FILE, 'utf8')) || {}; } catch { return {}; }
}
async function saveHistory(h) {
  try {
    await fs.mkdir(path.dirname(HISTORY_FILE), { recursive: true });
    await fs.writeFile(HISTORY_FILE, JSON.stringify(h));
  } catch {}
}

async function poll() {
  const now = Date.now();
  const scan = await run(['--scan', '-j']);
  if (scan.missing) return { state: 'missing', hint: HINTS.missing, drives: [], updatedAt: now };
  const devices = parseJson(scan.stdout)?.devices || [];
  if (!devices.length) {
    const denied = /permission denied|password is required|a terminal is required/i.test(scan.stderr || '');
    return { state: denied ? 'denied' : 'none', hint: denied ? HINTS.denied : HINTS.none, drives: [], updatedAt: now };
  }
  const history = await loadHistory();
  const drives = [];
  let denied = false;
  for (const dev of devices) {
    const r = await run(['-a', '-j', '-d', dev.type, dev.name]);
    const parsed = parseSmartctl(parseJson(r.stdout) || { smartctl: { messages: [{ string: r.stderr || '' }] } });
    if (parsed.error) { denied ||= parsed.error === 'denied' || /password is required/i.test(r.stderr || ''); continue; }
    const samples = history[parsed.device] || [];
    drives.push(withTrend(parsed, samples, now));
    const next = [...samples.filter((s) => now - s.ts <= HISTORY_MS), { ts: now, bytes: parsed.bytesWritten, errors: errorTotal(parsed) }];
    history[parsed.device] = next;
  }
  if (drives.length) await saveHistory(history);
  if (!drives.length) return { state: denied ? 'denied' : 'none', hint: denied ? HINTS.denied : HINTS.none, drives, updatedAt: now };
  return { state: 'ok', hint: null, drives, updatedAt: now };
}

let cached = { state: 'pending', hint: null, drives: [], updatedAt: 0 };
let inFlight = null;
let lastStart = 0;

// Cheap to call every tick: returns the cache and refreshes in the background when due.
export function collectSmart() {
  if (!inFlight && Date.now() - lastStart >= (cached.state === 'pending' ? 0 : INTERVAL_MS)) {
    lastStart = Date.now();
    inFlight = poll().then((r) => { cached = r; }).catch(() => {}).finally(() => { inFlight = null; });
  }
  return cached;
}
