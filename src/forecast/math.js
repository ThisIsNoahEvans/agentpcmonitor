// Robust trend and ETA maths for forecasts. Pure functions over [[tMs, value]] series.

const MAX_FIT_POINTS = 120;

/** Theil-Sen slope (value per ms): the median of all pairwise slopes, so outliers barely matter. */
export function theilSen(points) {
  let pts = points;
  if (pts.length > MAX_FIT_POINTS) {
    const step = pts.length / MAX_FIT_POINTS;
    pts = Array.from({ length: MAX_FIT_POINTS }, (_, i) => points[Math.floor(i * step)]);
  }
  const slopes = [];
  for (let i = 0; i < pts.length; i++) {
    for (let j = i + 1; j < pts.length; j++) {
      const dt = pts[j][0] - pts[i][0];
      if (dt > 0) slopes.push((pts[j][1] - pts[i][1]) / dt);
    }
  }
  if (!slopes.length) return 0;
  slopes.sort((a, b) => a - b);
  const mid = slopes.length >> 1;
  return slopes.length % 2 ? slopes[mid] : (slopes[mid - 1] + slopes[mid]) / 2;
}

/** The part of a series after its last drop of at least `drop` (a cleanup or a limit reset). */
export function afterLastDrop(points, drop) {
  for (let i = points.length - 1; i > 0; i--) {
    if (points[i - 1][1] - points[i][1] >= drop) return { points: points.slice(i), dropped: true };
  }
  return { points, dropped: false };
}

/**
 * Time until the series reaches `capacity`.
 * status: 'ok' (etaMs, ratePerHour), 'insufficient', 'flat' (no upward trend) or 'full'.
 */
export function forecastFull(series, { capacity = 100, drop, lookbackMs, minPoints, minSpanMs, minRatePerHour, now }) {
  const recent = series.filter((p) => p[0] >= now - lookbackMs);
  const { points } = afterLastDrop(recent, drop);
  if (points.length < minPoints || points[points.length - 1][0] - points[0][0] < minSpanMs) return { status: 'insufficient' };
  const last = points[points.length - 1][1];
  if (last >= capacity) return { status: 'full' };
  const ratePerHour = theilSen(points) * 3_600_000;
  if (!(ratePerHour >= minRatePerHour)) return { status: 'flat' };
  return { status: 'ok', ratePerHour, etaMs: ((capacity - last) / ratePerHour) * 3_600_000 };
}

export function fmtEta(ms) {
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${Math.max(min, 1)}m`;
  const h = ms / 3_600_000;
  if (h < 48) return `${Math.round(h)}h`;
  return `${Math.round(h / 24)}d`;
}
