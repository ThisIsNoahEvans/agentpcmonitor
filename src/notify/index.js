// Notification service: runs the engine, keeps history and subscriptions, and
// handles the push API.
import fs from 'node:fs/promises';
import { closeAgentEventsDb, collectAgentEvents } from '../collectors/agentEvents.js';
import { cleanQuietHours, isValidTimeZone, planDelivery, snoozeUntil, suppressionReason } from './delivery.js';
import { createEngine } from './engine.js';
import { buildDigest, dueRun, parseTime, validTimeZone } from './digest.js';
import { fleetDigestLines, registerLegacyDigest } from './fleetBridge.js';
import { CATEGORIES } from './rules.js';
import { readJson, writeJson } from './store.js';
import { getThresholdOverrides, setThresholdOverrides, THRESHOLDS, validateThresholds } from './thresholds.js';
import { generateVapidKeys, isValidSubscription, sendPush } from './webpush.js';

const AGENT_POLL_MS = 10_000;
const MAX_HISTORY = 100;
const MAX_DEVICES = 20;
const MAX_SEPARATE = 4;
const CATEGORY_IDS = CATEGORIES.map((c) => c.id);
const DEFAULT_CATEGORY_IDS = CATEGORIES.filter((c) => !c.optIn).map((c) => c.id);
const DIGEST_CHECK_MS = 60_000;

export async function createNotifier({ onAlerts } = {}) {
  let vapid = await readJson('vapid.json', null);
  if (!vapid) {
    vapid = generateVapidKeys();
    await writeJson('vapid.json', vapid);
  }
  let devices = await readJson('subscriptions.json', []);
  try { setThresholdOverrides(validateThresholds(await readJson('thresholds.json', {}))); } catch (err) { console.error(`[thresholds] ignoring saved values: ${err.message}`); }
  const history = await readJson('alerts.json', []);
  const engine = createEngine(await readJson('alert-state.json', null));
  const bootId = await fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8').then((s) => s.trim()).catch(() => null);

  let agentEvents = [];
  let agentPolledAt = 0;
  let busy = false;
  const startedAt = Date.now();

  // APM_DIGEST_TIME is HH:MM wall-clock in APM_DIGEST_TZ (default: this machine); "off" disables.
  const digestTime = /^off$/i.test(process.env.APM_DIGEST_TIME || '') ? null : parseTime(process.env.APM_DIGEST_TIME || '08:00');
  const digestTz = validTimeZone(process.env.APM_DIGEST_TZ) ? process.env.APM_DIGEST_TZ : Intl.DateTimeFormat().resolvedOptions().timeZone;
  const digestState = await readJson('digest-state.json', { lastHandled: 0, diskUsedBytes: null });
  let diskUsedBytes = null;

  const saveDevices = () => writeJson('subscriptions.json', devices);

  async function deliver(device, message) {
    try {
      const result = await sendPush(device.subscription, message, {
        vapid,
        // The app's own origin, which the push service already knows.
        subject: process.env.VAPID_SUBJECT || device.origin || 'https://example.com',
        urgency: message.urgent ? 'high' : 'normal',
      });
      if (result.gone) {
        devices = devices.filter((d) => d !== device);
        await saveDevices();
      } else if (!result.ok) {
        console.error(`[push] ${new URL(device.subscription.endpoint).hostname} returned ${result.status} ${result.detail}`);
      }
      return result;
    } catch (err) {
      console.error(`[push] ${err.message}`);
      return { ok: false, status: 0, detail: err.message };
    }
  }

  async function dispatch(perDevice) {
    await Promise.all([...perDevice].map(async ([device, wanted]) => {
      if (!wanted.length) return;
      // A burst becomes one summary rather than a wall of notifications.
      const messages = wanted.length > MAX_SEPARATE
        ? [{
            title: `${wanted.length} new alerts`,
            body: wanted.slice(0, 4).map((a) => a.title).join('\n'),
            tag: `summary-${wanted[0].at}`,
            urgent: wanted.some((a) => a.urgent),
          }]
        : wanted.map((a) => ({ title: a.title, body: a.body, tag: a.key, urgent: a.urgent }));
      for (const m of messages) await deliver(device, m);
    }));
  }

  function digestMessage(now) {
    const delta = diskUsedBytes != null && digestState.diskUsedBytes != null ? diskUsedBytes - digestState.diskUsedBytes : null;
    const base = buildDigest(history, { now, diskDeltaBytes: delta });
    // Other machines ride in this digest, so the fleet never sends a second morning message.
    const fleet = fleetDigestLines(now);
    if (!fleet.length) return base;
    if (!base) return { title: 'Daily digest', body: fleet.join('\n'), tag: 'digest', urgent: false, alertCount: 0 };
    return { ...base, body: `${base.body}\n${fleet.join('\n')}` };
  }
  registerLegacyDigest(() => Boolean(digestTime) && devices.some((d) => d.categories.includes('digest')));

  async function digestTick(now = Date.now()) {
    if (!digestTime || !devices.length) return;
    const due = dueRun(now, digestState.lastHandled, digestTime, digestTz);
    if (due == null) return;
    // Record first, so a slow send can never repeat.
    digestState.lastHandled = due;
    const message = digestMessage(now);
    if (diskUsedBytes != null) digestState.diskUsedBytes = diskUsedBytes;
    await writeJson('digest-state.json', digestState);
    if (!message) return;
    await Promise.all(devices.filter((d) => d.categories.includes('digest') && !suppressionReason(d, { category: 'digest', urgent: false }, now)).map((d) => deliver(d, message)));
  }

  const digestTimer = setInterval(() => digestTick().catch((err) => console.error(`[digest] ${err.message}`)), DIGEST_CHECK_MS);
  digestTimer.unref();

  function publish(alerts) {
    const now = Date.now();
    // Alerts every interested device is snoozed for are kept, marked suppressed.
    const { perDevice, recorded } = planDelivery(devices, alerts, now);
    history.unshift(...recorded);
    history.length = Math.min(history.length, MAX_HISTORY);
    writeJson('alerts.json', history);
    onAlerts?.({ alerts: history, categories: CATEGORIES });
    dispatch(perDevice).catch((err) => console.error(`[push] ${err.message}`));
  }

  async function observe(snapshot) {
    diskUsedBytes = (snapshot.storage?.filesystems || []).find((f) => f.mount === '/')?.usedBytes ?? diskUsedBytes;
    if (busy) return;
    busy = true;
    try {
      const now = Date.now();
      if (now - agentPolledAt >= AGENT_POLL_MS) {
        agentPolledAt = now;
        agentEvents = await collectAgentEvents(engine.eventsSince(now));
      }
      // Slow collectors report empty values until their first run completes.
      if (now - startedAt < 10_000) return;
      const alerts = engine.evaluate(snapshot, agentEvents, { now, bootId });
      if (engine.takeDirty()) writeJson('alert-state.json', engine.state);
      if (!alerts.length) return;
      publish(alerts);
    } finally {
      busy = false;
    }
  }

  const findDevice = (endpoint) => devices.find((d) => d.subscription.endpoint === endpoint);
  const cleanCategories = (list) => (Array.isArray(list) ? CATEGORY_IDS.filter((id) => list.includes(id)) : DEFAULT_CATEGORY_IDS);

  const thresholdsPayload = () => ({ thresholds: THRESHOLDS, overrides: getThresholdOverrides() });
  const prefsOf = (d) => ({
    categories: d.categories,
    quietHours: d.quietHours || cleanQuietHours(null),
    snoozes: Object.fromEntries(Object.entries(d.snoozes || {}).filter(([, until]) => until > Date.now())),
  });

  // Returns [status, body], or null when the route is not ours.
  async function handle(method, pathname, body, origin) {
    if (method === 'GET' && pathname === '/api/alerts') return [200, { alerts: history, categories: CATEGORIES, ...thresholdsPayload() }];
    if (method === 'GET' && pathname === '/api/push/key') return [200, { publicKey: vapid.publicKey }];
    if (method !== 'POST' || !pathname.startsWith('/api/push/')) return null;

    if (pathname === '/api/push/subscribe') {
      const sub = body?.subscription;
      if (!isValidSubscription(sub)) return [400, { ok: false, error: 'Not a supported push subscription' }];
      const existing = findDevice(sub.endpoint);
      const device = {
        subscription: { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } },
        // Omitted on the app's routine re-sync, which must not reset the choices.
        categories: body.categories ? cleanCategories(body.categories) : existing?.categories || DEFAULT_CATEGORY_IDS,
        quietHours: existing?.quietHours,
        snoozes: existing?.snoozes,
        origin: /^https:\/\/[^/]+$/.test(origin || '') ? origin : existing?.origin || null,
      };
      devices = [...devices.filter((d) => d !== existing), device].slice(-MAX_DEVICES);
      await saveDevices();
      return [200, { ok: true, categories: device.categories, ...prefsOf(device) }];
    }

    if (pathname === '/api/push/thresholds') {
      try {
        const next = body?.reset ? {} : validateThresholds(body?.values);
        setThresholdOverrides(next);
        await writeJson('thresholds.json', next);
        return [200, { ok: true, ...thresholdsPayload() }];
      } catch (err) {
        return [400, { ok: false, error: err.message }];
      }
    }

    const device = findDevice(body?.endpoint);
    if (!device) return [404, { ok: false, error: 'This device is not subscribed' }];
    if (pathname === '/api/push/unsubscribe') {
      devices = devices.filter((d) => d !== device);
      await saveDevices();
      return [200, { ok: true }];
    }
    if (pathname === '/api/push/prefs') {
      if (body.quietHours) {
        try { device.quietHours = cleanQuietHours(body.quietHours); } catch (err) { return [400, { ok: false, error: err.message }]; }
      }
      await saveDevices();
      return [200, { ok: true, ...prefsOf(device) }];
    }
    if (pathname === '/api/push/snooze') {
      const target = body.category === 'all' || CATEGORY_IDS.includes(body.category) ? body.category : null;
      if (!target) return [400, { ok: false, error: 'Unknown category' }];
      const tz = isValidTimeZone(body.tz) ? body.tz : device.quietHours?.tz;
      device.snoozes = { ...device.snoozes };
      if (body.until === 'off') delete device.snoozes[target];
      else {
        const until = snoozeUntil(body.until, Date.now(), tz);
        if (!until) return [400, { ok: false, error: 'Choose 1h, 4h or tomorrow' }];
        device.snoozes[target] = until;
      }
      await saveDevices();
      return [200, { ok: true, ...prefsOf(device) }];
    }
    if (pathname === '/api/push/test') {
      const result = await deliver(device, { title: 'Test notification', body: 'Agent PC Monitor can reach this device.', tag: 'test' });
      return [result.ok ? 200 : 502, { ok: result.ok, error: result.ok ? null : `Push service returned ${result.status} ${result.detail}` }];
    }
    if (pathname === '/api/push/test-digest') {
      const message = digestMessage(Date.now()) || { title: 'Daily digest', body: 'Nothing happened in the last 24 hours.', tag: 'digest' };
      const result = await deliver(device, message);
      return [result.ok ? 200 : 502, { ok: result.ok, error: result.ok ? null : `Push service returned ${result.status} ${result.detail}` }];
    }
    return null;
  }

  return { publish, observe, handle, digestTick, close: () => { clearInterval(digestTimer); registerLegacyDigest(null); closeAgentEventsDb(); } };
}
