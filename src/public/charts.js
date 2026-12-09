// Lightweight, interactive SVG charting engine (zero deps, zero per-frame DOM churn).
import { esc, fmtBytes, fmtClock } from './fmt.js';

export function sparkShell(colorVar, gradId) {
  return `<svg class="spark" viewBox="0 0 300 56" preserveAspectRatio="none" aria-hidden="true">
    <defs><linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="${colorVar}" stop-opacity=".28"/>
      <stop offset="1" stop-color="${colorVar}" stop-opacity="0"/>
    </linearGradient></defs>
    <polygon data-area points="" fill="url(#${gradId})"/>
    <polyline data-line points="" fill="none" stroke="${colorVar}" stroke-width="1.8" vector-effect="non-scaling-stroke" stroke-linejoin="round" stroke-linecap="round"/>
    <line data-xhair class="spark-xhair" x1="0" x2="0" y1="0" y2="56" visibility="hidden"/>
    <circle data-dot class="spark-dot" cx="0" cy="0" r="3" fill="${colorVar}" visibility="hidden"/>
  </svg>`;
}

export function updateSpark(svg, history, key, max = 100) {
  if (!svg) return;
  const n = history.length;
  if (n < 2) return;
  const w = 300;
  const h = 56;
  const denom = n - 1;
  let pts = '';
  for (let i = 0; i < n; i++) {
    const raw = history[i][key] || 0;
    const v = raw > max ? max : raw < 0 ? 0 : raw;
    const x = ((i / denom) * w).toFixed(1);
    const y = (h - 3 - (v / max) * (h - 7)).toFixed(1);
    pts += i === 0 ? `${x},${y}` : ` ${x},${y}`;
  }
  svg.querySelector('[data-line]')?.setAttribute('points', pts);
  svg.querySelector('[data-area]')?.setAttribute('points', `0,${h} ${pts} ${w},${h}`);
}

export function bindSparkHover(svg, getHistory, key, max, onHover) {
  if (!svg || svg.dataset.hoverBound) return;
  svg.dataset.hoverBound = '1';
  const xhair = svg.querySelector('[data-xhair]');
  const dot = svg.querySelector('[data-dot]');

  svg.addEventListener('pointermove', (e) => {
    const hist = getHistory();
    const n = hist.length;
    if (n < 2) return;
    const rect = svg.getBoundingClientRect();
    if (!rect.width) return;
    const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const idx = Math.round(frac * (n - 1));
    const pt = hist[idx];
    const raw = pt[key] || 0;
    const v = raw > max ? max : raw < 0 ? 0 : raw;
    const x = (idx / (n - 1)) * 300;
    const y = 56 - 3 - (v / max) * (56 - 7);
    if (xhair) {
      xhair.setAttribute('x1', x.toFixed(1));
      xhair.setAttribute('x2', x.toFixed(1));
      xhair.setAttribute('visibility', 'visible');
    }
    if (dot) {
      dot.setAttribute('cx', x.toFixed(1));
      dot.setAttribute('cy', y.toFixed(1));
      dot.setAttribute('visibility', 'visible');
    }
    onHover?.(pt, raw);
  });

  svg.addEventListener('pointerleave', () => {
    xhair?.setAttribute('visibility', 'hidden');
    dot?.setAttribute('visibility', 'hidden');
    onHover?.(null, null);
  });
}

export function timeTicks(from, to, maxTicks = 6) {
  const span = Math.max(1, to - from);
  const candidates = [
    10 * 60_000,
    15 * 60_000,
    30 * 60_000,
    3_600_000,
    2 * 3_600_000,
    3 * 3_600_000,
    6 * 3_600_000,
    12 * 3_600_000,
    86_400_000,
    2 * 86_400_000,
    5 * 86_400_000,
    7 * 86_400_000,
  ];
  let step = candidates[candidates.length - 1];
  for (const c of candidates) {
    if (span / c <= maxTicks) { step = c; break; }
  }
  const d = new Date(from);
  if (step >= 86_400_000) {
    d.setHours(24, 0, 0, 0);
  } else if (step >= 3_600_000) {
    const hrs = step / 3_600_000;
    d.setMinutes(0, 0, 0);
    d.setHours(Math.ceil((d.getHours() + 0.01) / hrs) * hrs);
  } else {
    const mins = step / 60_000;
    d.setSeconds(0, 0);
    d.setMinutes(Math.ceil((d.getMinutes() + 0.01) / mins) * mins);
  }
  const out = [];
  for (let t = d.getTime(); t < to; t += step) {
    const dt = new Date(t);
    const label = step >= 86_400_000
      ? dt.toLocaleDateString([], span > 10 * 86_400_000 ? { month: 'short', day: 'numeric' } : { weekday: 'short', day: 'numeric' })
      : dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    out.push([t, label]);
  }
  return out;
}

function nearestIndex(points, targetT) {
  let lo = 0;
  let hi = points.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid][0] < targetT) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(points[lo - 1][0] - targetT) < Math.abs(points[lo][0] - targetT)) {
    return lo - 1;
  }
  return lo;
}

function stepValueAt(points, t) {
  if (!points.length) return 0;
  let lo = 0;
  let hi = points.length - 1;
  if (t < points[0][0]) return 0;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (points[mid][0] <= t) lo = mid;
    else hi = mid - 1;
  }
  return points[lo][1];
}

export function fmtChartValue(v, unit, tempUnit = 'C') {
  if (v == null || !Number.isFinite(v)) return '—';
  if (unit === 'B/s') return `${fmtBytes(v)}/s`;
  if (unit === '°C') return tempUnit === 'F' ? `${Math.round((v * 9) / 5 + 32)}°F` : `${v.toFixed(1)}°C`;
  if (unit === '%') return `${v.toFixed(v >= 10 || v === 0 ? 0 : 1)}%`;
  return `${Math.round(v)}${unit || ''}`;
}

/**
 * Interactive multi-series SVG chart with hover crosshair + floating tooltip.
 *
 * series: [{
 *   id, label, color, unit,
 *   points: [[ts, val], ...],
 *   area?: boolean,
 *   step?: boolean,
 *   axis?: 'left' | 'right',
 *   max?: number,
 * }]
 */
export function renderInteractiveChart(container, {
  from,
  to,
  series = [],
  leftMax = 100,
  leftUnit = '%',
  leftPad = 36,
  rightPad = 14,
  topPad = 10,
  bottomPad = 20,
  leftLabel = '',
  tempUnit = 'C',
  ariaLabel = 'Time series chart',
  onHoverTime = null,
}) {
  if (!container) return;
  const w = Math.max(220, container.clientWidth);
  const h = Math.max(90, container.clientHeight);

  const rightSeries = series.filter((s) => s.axis === 'right' && s.points?.length);
  const effectiveRightPad = rightSeries.length ? Math.max(rightPad, 28) : rightPad;
  const x0 = leftPad;
  const x1 = Math.max(x0 + 40, w - effectiveRightPad);
  const yTop = topPad;
  const yBot = Math.max(yTop + 30, h - bottomPad);
  const span = Math.max(1, to - from);
  const x = (t) => x0 + ((t - from) / span) * (x1 - x0);
  const yL = (v) => yBot - (Math.min(leftMax, Math.max(0, v)) / (leftMax || 1)) * (yBot - yTop);

  let rightMax = 1;
  for (const s of rightSeries) {
    rightMax = Math.max(rightMax, s.max || 0, ...s.points.map((p) => p[1]));
  }
  const yR = (v) => yBot - (Math.min(rightMax, Math.max(0, v)) / rightMax) * (yBot - yTop);

  const yTicks = [0, leftMax / 2, leftMax];
  const xTicks = timeTicks(from, to, Math.max(3, Math.floor((x1 - x0) / 85)));

  let svg = `<svg class="ichart-svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(ariaLabel)}">`;

  // Grid & left Y labels
  for (const v of yTicks) {
    const yy = yL(v).toFixed(1);
    svg += `<line class="grid" x1="${x0}" x2="${x1}" y1="${yy}" y2="${yy}"/>`;
    const lbl = leftUnit === 'B/s'
      ? (v === 0 ? '0' : fmtBytes(v))
      : leftUnit === '°C'
        ? (tempUnit === 'F' ? `${Math.round((v * 9) / 5 + 32)}°` : `${Math.round(v)}°`)
        : `${Math.round(v)}${leftUnit}`;
    svg += `<text class="axis" x="${x0 - 6}" y="${Number(yy) + 3}" text-anchor="end">${esc(lbl)}</text>`;
  }

  // Vertical time grid
  for (const [t, label] of xTicks) {
    const xx = x(t).toFixed(1);
    svg += `<line class="grid v" x1="${xx}" x2="${xx}" y1="${yTop}" y2="${yBot}"/>`;
    svg += `<text class="axis" x="${xx}" y="${h - 4}" text-anchor="middle">${esc(label)}</text>`;
  }

  if (leftLabel) {
    svg += `<text class="chart-lbl" x="8" y="${yTop + 12}">${esc(leftLabel)}</text>`;
  }

  // Right-axis stepped/area series first (so primary lines sit crisply above)
  for (const s of rightSeries) {
    const pts = s.points;
    if (!pts.length) continue;
    let d = `M${x(pts[0][0]).toFixed(1)},${yBot}`;
    let prev = 0;
    for (const [t, val] of pts) {
      const xt = x(t).toFixed(1);
      d += ` L${xt},${yR(prev).toFixed(1)} L${xt},${yR(val).toFixed(1)}`;
      prev = val;
    }
    svg += `<path class="chart-step" d="${d} L${x1.toFixed(1)},${yR(prev).toFixed(1)} L${x1.toFixed(1)},${yBot} Z" style="fill:${s.color};stroke:${s.color}"/>`;
    svg += `<text class="axis" x="${x1 + 5}" y="${yTop + 8}" style="fill:${s.color}">${rightMax}</text>`;
    svg += `<text class="axis" x="${x1 + 5}" y="${yBot}" style="fill:${s.color}">0</text>`;
  }

  // Left-axis line/area series
  const leftSeries = series.filter((s) => s.axis !== 'right' && s.points?.length);
  for (const s of leftSeries) {
    const pts = s.points;
    const str = pts.map(([t, v]) => `${x(t).toFixed(1)},${yL(v).toFixed(1)}`).join(' ');
    if (s.area) {
      svg += `<polygon class="chart-area" style="fill:${s.color}" points="${x(pts[0][0]).toFixed(1)},${yBot} ${str} ${x(pts[pts.length - 1][0]).toFixed(1)},${yBot}"/>`;
    }
    svg += `<polyline class="chart-line" style="stroke:${s.color}" points="${str}"/>`;
  }

  // Crosshair & active dots (hidden until hover)
  svg += `<line data-xhair class="chart-xhair" x1="${x0}" x2="${x0}" y1="${yTop}" y2="${yBot}" visibility="hidden"/>`;
  for (const s of series) {
    if (!s.points?.length) continue;
    svg += `<circle data-dot="${esc(s.id)}" class="chart-dot" cx="0" cy="0" r="3.5" style="fill:${s.color}" visibility="hidden"/>`;
  }
  svg += '</svg><div class="chart-tip hidden" data-tip></div>';

  container.innerHTML = svg;

  const svgEl = container.querySelector('svg');
  const xhair = svgEl.querySelector('[data-xhair]');
  const tip = container.querySelector('[data-tip]');

  function hide() {
    xhair?.setAttribute('visibility', 'hidden');
    for (const c of svgEl.querySelectorAll('[data-dot]')) c.setAttribute('visibility', 'hidden');
    tip?.classList.add('hidden');
    onHoverTime?.(null);
  }

  function handleMove(e) {
    const rect = svgEl.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    if (mx < x0 - 4 || mx > x1 + 4) return hide();
    const clampedX = Math.max(x0, Math.min(x1, mx));
    const targetT = from + ((clampedX - x0) / (x1 - x0)) * span;

    // Snap X to nearest timestamp of first left series if present
    let snapT = targetT;
    if (leftSeries.length && leftSeries[0].points.length) {
      const idx = nearestIndex(leftSeries[0].points, targetT);
      snapT = leftSeries[0].points[idx][0];
    }
    const sx = x(snapT);
    xhair.setAttribute('x1', sx.toFixed(1));
    xhair.setAttribute('x2', sx.toFixed(1));
    xhair.setAttribute('visibility', 'visible');

    const rows = [];
    for (const s of series) {
      if (!s.points?.length) continue;
      const dot = svgEl.querySelector(`[data-dot="${CSS.escape(s.id)}"]`);
      let val;
      let py;
      if (s.step || s.axis === 'right') {
        val = stepValueAt(s.points, snapT);
        py = s.axis === 'right' ? yR(val) : yL(val);
      } else {
        const idx = nearestIndex(s.points, snapT);
        val = s.points[idx][1];
        py = yL(val);
      }
      if (dot) {
        dot.setAttribute('cx', sx.toFixed(1));
        dot.setAttribute('cy', py.toFixed(1));
        dot.setAttribute('visibility', 'visible');
      }
      rows.push(`<div class="ct-row"><i style="background:${s.color}"></i><span>${esc(s.label)}</span><b class="num">${esc(fmtChartValue(val, s.unit ?? leftUnit, tempUnit))}</b></div>`);
    }

    const dt = new Date(snapT);
    const timeStr = span > 2 * 86_400_000
      ? dt.toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
      : fmtClock(snapT);

    tip.innerHTML = `<div class="ct-time">${esc(timeStr)}</div>${rows.join('')}`;
    tip.classList.remove('hidden');

    const tipW = tip.offsetWidth || 140;
    const tipLeft = sx + 14 + tipW > w ? Math.max(4, sx - tipW - 12) : sx + 14;
    tip.style.left = `${tipLeft}px`;
    tip.style.top = `${Math.max(4, Math.min(h - (tip.offsetHeight || 60) - 4, 8))}px`;
    onHoverTime?.(snapT);
  }

  svgEl.addEventListener('pointermove', handleMove);
  svgEl.addEventListener('pointerleave', hide);
}
