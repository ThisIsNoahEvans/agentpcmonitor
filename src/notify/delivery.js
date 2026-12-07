// Decides, per device, which alerts are delivered and which are held back by
// snooze or quiet hours. Pure functions so the behaviour can be tested.
const WAKE_MINUTES = 8 * 60; // "until tomorrow" means 08:00 local
export const SNOOZES = { '1h': 3_600_000, '4h': 4 * 3_600_000 };

export function isValidTimeZone(tz) {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: tz });
    return typeof tz === 'string' && tz.length > 0;
  } catch {
    return false;
  }
}

export function localMinutes(ts, tz) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz || 'UTC', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(ts);
  const get = (t) => Number(parts.find((p) => p.type === t).value);
  return get('hour') * 60 + get('minute');
}

const toMinutes = (hhmm) => {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm || '');
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

export function cleanQuietHours(q) {
  const bypassCritical = q?.bypassCritical !== false;
  if (!q?.enabled) return { enabled: false, start: '22:00', end: '07:00', tz: isValidTimeZone(q?.tz) ? q.tz : 'UTC', bypassCritical };
  const start = toMinutes(q.start);
  const end = toMinutes(q.end);
  if (start == null || end == null) throw new Error('Quiet hours need start and end times as HH:MM');
  if (start === end) throw new Error('Quiet hours start and end must differ');
  if (!isValidTimeZone(q.tz)) throw new Error('Unknown time zone');
  return { enabled: true, start: q.start, end: q.end, tz: q.tz, bypassCritical };
}

export function inQuietHours(q, now) {
  if (!q?.enabled) return false;
  const s = toMinutes(q.start);
  const e = toMinutes(q.end);
  const m = localMinutes(now, q.tz);
  return s < e ? m >= s && m < e : m >= s || m < e; // the window may cross midnight
}

// Timestamp the snooze ends, or null for an unknown choice.
export function snoozeUntil(choice, now, tz) {
  if (SNOOZES[choice]) return now + SNOOZES[choice];
  if (choice === 'tomorrow') {
    const delta = (WAKE_MINUTES - localMinutes(now, tz) + 1440) % 1440 || 1440;
    return now + delta * 60_000;
  }
  return null;
}

// Why this alert is held for this device, or null when it should be delivered.
export function suppressionReason(device, alert, now) {
  const quiet = device.quietHours;
  const bypass = alert.urgent && quiet?.bypassCritical !== false;
  const snoozes = device.snoozes || {};
  const until = Math.max(snoozes[alert.category] || 0, snoozes.all || 0);
  if (until > now) return bypass ? null : 'snoozed';
  return !bypass && inQuietHours(quiet, now) ? 'quiet hours' : null;
}

// Per-device lists to send, plus the alerts as recorded in history: any alert
// that every interested device held back is marked `suppressed`.
export function planDelivery(devices, alerts, now) {
  const perDevice = new Map();
  const held = new Map();
  const sent = new Set();
  const wanted = new Set();
  for (const device of devices) {
    const send = [];
    for (const a of alerts) {
      if (!device.categories.includes(a.category)) continue;
      wanted.add(a);
      const why = suppressionReason(device, a, now);
      if (why) { if (!held.has(a)) held.set(a, why); } else { send.push(a); sent.add(a); }
    }
    perDevice.set(device, send);
  }
  const recorded = alerts.map((a) => (wanted.has(a) && !sent.has(a) ? { ...a, suppressed: held.get(a) } : a));
  return { perDevice, recorded };
}
