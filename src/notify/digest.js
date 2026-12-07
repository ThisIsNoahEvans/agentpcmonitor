// Daily digest: pure helpers to decide when it is due and what it says.
// Times are wall-clock in a time zone, so DST shifts never move or double a run.

export const DAY_MS = 86_400_000;

export function parseTime(text) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(text ?? '').trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
  return { hour: Number(m[1]), minute: Number(m[2]) };
}

export function validTimeZone(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function zoneParts(ms, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
  }).formatToParts(new Date(ms)).map((x) => [x.type, Number(x.value)]));
  return p;
}

// Milliseconds the zone is ahead of UTC at an instant.
function offsetAt(ms, tz) {
  const p = zoneParts(ms, tz);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

// The instant a wall-clock time occurs on a calendar day. A time skipped by
// spring-forward lands just after the gap; a repeated one uses its first pass.
export function zonedInstant({ year, month, day }, { hour, minute }, tz) {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  const candidates = [wall - offsetAt(wall - DAY_MS, tz), wall - offsetAt(wall + DAY_MS, tz)];
  const valid = candidates.filter((c) => offsetAt(c, tz) === wall - c);
  return valid.length ? Math.min(...valid) : candidates[0];
}

// Latest scheduled instant at or before `now`.
export function lastScheduled(now, time, tz) {
  const today = zoneParts(now, tz);
  for (let back = 0; back < 3; back++) {
    const d = new Date(Date.UTC(today.year, today.month - 1, today.day - back));
    const at = zonedInstant({ year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() }, time, tz);
    if (at <= now) return at;
  }
  return null;
}

// Due when a scheduled time has passed since the last one handled. A machine
// that was off catches up once, never once per missed day.
export function dueRun(now, lastHandled, time, tz) {
  const at = lastScheduled(now, time, tz);
  return at != null && at > (lastHandled || 0) ? at : null;
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const gb = (b) => `${(Math.abs(b) / 1024 ** 3).toFixed(1)} GB`;

// Summarise the alert history over the 24h before `now`. Returns null when
// nothing happened, so there is nothing to send.
export function buildDigest(alerts, { now, diskDeltaBytes = null } = {}) {
  const recent = alerts.filter((a) => a.at > now - DAY_MS && a.at <= now);
  const by = (category) => recent.filter((a) => a.category === category);
  const failed = (a) => /failed/i.test(a.title);
  const done = by('agent-done');
  const lines = [];

  if (done.length) {
    const bad = done.filter(failed).length;
    lines.push(`Agents: ${plural(done.length - bad, 'run')} finished${bad ? `, ${bad} failed` : ''}`);
  }
  const asks = by('agent-input').length;
  if (asks) lines.push(`Agents asked for you ${plural(asks, 'time')}`);

  const limits = by('limits');
  if (limits.length) lines.push(`Limits: ${limits.slice(0, 3).map((a) => a.title).join('; ')}${limits.length > 3 ? ` +${limits.length - 3} more` : ''}`);

  const runners = by('runners');
  if (runners.length) lines.push(`Runners: ${plural(runners.length, 'problem')}`);

  const other = recent.filter((a) => !['agent-done', 'agent-input', 'limits', 'runners'].includes(a.category));
  if (other.length) lines.push(`Other alerts: ${other.length}`);

  if (!lines.length) return null;
  if (diskDeltaBytes != null && Math.abs(diskDeltaBytes) >= 1024 ** 3) {
    lines.push(`Disk: ${diskDeltaBytes > 0 ? '+' : '-'}${gb(diskDeltaBytes)} used`);
  }
  return { title: 'Daily digest', body: lines.join('\n'), tag: 'digest', urgent: false, alertCount: recent.length };
}
