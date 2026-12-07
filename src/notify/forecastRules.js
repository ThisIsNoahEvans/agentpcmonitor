// Forecast alert conditions: disks projected to fill, AI limits projected to run out
// before they reset. Inputs come from snapshot.forecasts (see forecast/tracker.js).
import { fmtEta } from '../forecast/math.js';

const DAY = 86_400_000;
export const DISK_ALERT_DAYS = Number(process.env.APM_FORECAST_DISK_DAYS) > 0 ? Number(process.env.APM_FORECAST_DISK_DAYS) : 7;

export function forecastConditions(s, out) {
  for (const d of s.forecasts?.disks || []) {
    const soon = d.status === 'ok' && d.etaMs <= DISK_ALERT_DAYS * DAY;
    // Clear only once the trend is clearly gone, so a wobbling ETA does not re-fire.
    const gone = d.status !== 'ok' || d.etaMs > (DISK_ALERT_DAYS + 3) * DAY;
    out.push({
      key: `disk-forecast:${d.mount}`, category: 'storage', raise: soon, clear: gone, holdSec: 3600,
      title: 'Disk projected to fill',
      body: soon ? `${d.mount} is ${Math.round(d.usedPct)}% full and will fill in about ${fmtEta(d.etaMs)} at the current pace` : '',
    });
  }
  for (const l of s.forecasts?.limits || []) {
    // At 90%+ the existing "nearly used up" alert already covers it.
    const raise = l.willHit && l.usedPct < 90;
    out.push({
      key: `limit-forecast:${l.id}:${l.win}`, category: 'limits', raise, clear: !l.willHit, holdSec: 300,
      title: `${l.name} on pace to hit its limit`,
      body: raise ? `${l.label} limit in about ${fmtEta(l.etaMs)} at the current pace, before it resets` : '',
    });
  }
}
