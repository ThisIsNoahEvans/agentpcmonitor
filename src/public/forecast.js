// ETAs on the Storage and AI limits cards. Polls /api/forecasts and renders into
// its own containers, so the main renderers never overwrite them.
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function fmtEta(ms) {
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${Math.max(min, 1)} min`;
  const h = ms / 3_600_000;
  if (h < 48) return `${Math.round(h)} h`;
  return `${Math.round(h / 24)} days`;
}

function box(id, anchorSel, where) {
  let el = document.getElementById(id);
  if (!el) {
    const anchor = document.querySelector(anchorSel);
    if (!anchor) return null;
    el = document.createElement('div');
    el.id = id;
    el.className = 'forecasts muted';
    el.style.cssText = 'font-size:.85rem;display:flex;flex-direction:column;gap:2px;margin:6px 0';
    anchor.insertAdjacentElement(where, el);
  }
  return el;
}

function render(f) {
  const disks = box('forecast-disks', '#dirs', 'beforebegin');
  if (disks) {
    const rows = (f.disks || []).filter((d) => d.status === 'ok' && d.etaMs < 365 * 86_400_000);
    disks.innerHTML = rows.map((d) => `<div>${esc(d.mount)} full in ~${fmtEta(d.etaMs)} at the current pace</div>`).join('');
  }
  const limits = box('forecast-limits', '#limits-grid', 'afterend');
  if (limits) {
    const rows = (f.limits || []).filter((l) => l.willHit);
    limits.innerHTML = rows.map((l) => `<div>${esc(l.name)}: ${esc(l.label)} limit in ~${fmtEta(l.etaMs)} at this pace, before it resets</div>`).join('');
  }
}

async function poll() {
  try {
    const res = await fetch('/api/forecasts', { cache: 'no-store' });
    if (res.ok) render(await res.json());
  } catch {
    // keep whatever is shown
  }
}

poll();
setInterval(poll, 60_000);
