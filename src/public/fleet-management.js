// Machine view: permissioned maintenance for one explicit machine (issue #60).
// Loaded by the app shell as an optional fleet module:
//   render(root, { snapshot, pcs, scope, view, selectPC })
// Every operation is preview -> typed confirmation -> run, against POST /api/fleet/management.
import { esc, fmtBytes } from './fmt.js';

const ENDPOINT = '/api/fleet/management';
const LABELS = {
  'service-restart': 'Restart a service',
  'process-stop': 'Stop a runaway process',
  'storage-cleanup': 'Clean up storage',
  'monitor-update': 'Update the monitor',
  maintenance: 'Run maintenance',
  wake: 'Wake this machine',
};
const ORDER = ['service-restart', 'process-stop', 'storage-cleanup', 'monitor-update', 'maintenance'];
const states = new WeakMap();

// ---- pure view helpers (exported for tests) --------------------------------

export function targetLabel(kind, t) {
  if (kind === 'process-stop') return `${t.comm} · PID ${t.pid} · ${t.cpu}% CPU · ${t.rssMb} MB`;
  if (kind === 'storage-cleanup') return `${t.id} · older than ${t.days} d`;
  if (kind === 'maintenance') return t.label;
  return String(t);
}

export function targetValue(kind, t) {
  if (kind === 'process-stop') return { pid: t.pid, start: t.start };
  if (kind === 'storage-cleanup' || kind === 'maintenance') return t.id;
  return t;
}

export function planSummary(kind, p = {}) {
  switch (kind) {
    case 'service-restart':
      return `Restart <b>${esc(p.service)}</b> with ${esc(p.method)}.`;
    case 'process-stop':
      return `Stop <b>${esc(p.comm)}</b> (PID ${esc(p.pid)}, ${esc(p.cpu)}% CPU, ${esc(p.rssMb)} MB, started ${esc(p.start)}). ${esc(p.signal)}.`;
    case 'storage-cleanup': {
      const list = (p.sample || []).map((f) => `<li>${esc(f)}</li>`).join('');
      return `Delete <b>${esc(p.count)} files</b> (${fmtBytes(p.bytes)}) older than ${esc(p.olderThanDays)} days from <b>${esc(p.target)}</b>.` +
        `${p.truncated ? ' The scan hit its file limit; run again afterwards for the rest.' : ''}` +
        ' Files that change before you confirm are skipped.' +
        (list ? `<ul class="fm-files">${list}${p.count > (p.sample || []).length ? '<li>…</li>' : ''}</ul>` : '');
    }
    case 'monitor-update':
      if (p.upToDate) return 'The monitor is already on the latest verified commit.';
      return `Fast-forward ${esc(p.commits)} commit${p.commits === 1 ? '' : 's'} from <code>${esc(String(p.current).slice(0, 8))}</code> to signed <code>${esc(String(p.target).slice(0, 8))}</code>: ${esc(p.subject)}. Restart the monitor service afterwards.`;
    case 'maintenance':
      return `${esc(p.label)}: <code>${esc(p.command)}</code>`;
    case 'wake':
      return `Send a Wake-on-LAN packet to <code>${esc(p.mac)}</code> via ${esc(p.broadcast)}.`;
    default:
      return '';
  }
}

function chooser(pcs, machines) {
  const rows = pcs.map((pc) => {
    const a = machines[pc.id];
    const note = a ? (a.available ? 'Available' : a.wake ? 'Can be woken' : a.reason) : 'Unavailable';
    return `<li><button type="button" class="fm-btn" data-fm="select" data-id="${esc(pc.id)}">${esc(pc.hostname || pc.id)}</button><small>${esc(note)}</small></li>`;
  }).join('');
  return `<p class="fm-muted">Maintenance runs on one machine at a time. Pick a machine to see what it allows.</p><ul class="fm-choose">${rows}</ul>`;
}

function opRow(kind, op, busy) {
  if (!op || !op.supported) {
    return `<li class="fm-op off"><span>${LABELS[kind]}</span><small>${esc(op?.reason || 'Unavailable')}</small></li>`;
  }
  const targets = Array.isArray(op.targets) ? op.targets : [null];
  const buttons = targets.map((t, i) => {
    const label = t === null ? (kind === 'monitor-update' ? `Check ${esc(op.ref || 'updates')}` : 'Preview') : esc(targetLabel(kind, t));
    return `<button type="button" class="fm-btn" data-fm="preview" data-kind="${kind}" data-i="${i}" ${busy ? 'disabled' : ''}>${label}</button>`;
  }).join('');
  const empty = kind === 'process-stop' && !targets.length ? `<small>No runaway processes right now (≥${esc(op.thresholds?.cpu)}% CPU or ≥${esc(op.thresholds?.rssMb)} MB)</small>` : '';
  return `<li class="fm-op"><span>${LABELS[kind]}</span><div class="fm-targets">${buttons}${empty}</div></li>`;
}

function previewPanel(pv, hostname, busy) {
  const until = new Date(pv.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  return `<div class="fm-preview" role="group" aria-label="Confirm ${esc(LABELS[pv.kind])}">
    <h4>${esc(LABELS[pv.kind])} on ${esc(hostname)}</h4>
    <div class="fm-plan">${planSummary(pv.kind, pv.plan)}</div>
    <label>Type <b>${esc(pv.confirmPhrase)}</b> to confirm <small>(valid until ${esc(until)})</small>
      <input class="fm-input" data-fm="confirm-text" autocomplete="off" spellcheck="false" value="${esc(pv.typed || '')}"></label>
    <div class="fm-row">
      <button type="button" class="fm-btn danger" data-fm="confirm" ${busy || (pv.typed || '').trim() !== pv.confirmPhrase ? 'disabled' : ''}>Run on ${esc(hostname)}</button>
      <button type="button" class="fm-btn ghost" data-fm="cancel">Cancel</button>
    </div></div>`;
}

function auditList(entries) {
  if (!entries.length) return '<p class="fm-muted">No maintenance has been recorded.</p>';
  return `<ol class="fm-audit">${entries.map((e) => `<li><time>${esc(new Date(e.ts).toLocaleString())}</time>
    <span>${esc(e.side)} · ${esc(e.op || e.phase || '')} ${esc(e.kind || '')} ${esc(e.hostname || '')} ${esc(typeof e.target === 'string' ? e.target : e.target?.pid ? 'PID ' + e.target.pid : '')}</span>
    <b class="${e.result === 'ok' ? 'ok' : e.result === 'previewed' ? '' : 'bad'}">${esc(e.result)}</b>${e.reason ? `<small>${esc(e.reason)}</small>` : ''}</li>`).join('')}</ol>`;
}

/** Whole section markup for the current model. Pure; exported for tests. */
export function view({ snapshot, pcs = [], scope, state = {} }) {
  const machines = snapshot?.fleet?.management?.machines || {};
  const head = '<h3 class="fm-title">Maintenance</h3>';
  if (!snapshot?.fleet?.management) return `${head}<p class="fm-muted">Maintenance is unavailable: the host has not loaded the management module.</p>`;
  if (scope === 'all' || !scope) return head + chooser(pcs, machines);
  const pc = pcs.find((p) => p.id === scope);
  if (!pc) return `${head}<p class="fm-muted">This machine is no longer listed.</p>`;
  const a = machines[pc.id] || { available: false, reason: 'No data yet' };
  const busy = Boolean(state.busy);
  let body = '';
  if (state.preview) body += previewPanel(state.preview, pc.hostname, busy);
  if (a.available) {
    const ops = pc.extensions?.management?.ops || {};
    body += `<ul class="fm-ops">${ORDER.map((k) => opRow(k, ops[k], busy || state.preview)).join('')}</ul>`;
  } else {
    body += `<p class="fm-muted">Unavailable on ${esc(pc.hostname)}: ${esc(a.reason)}.</p>`;
  }
  if (a.wake && !state.preview) body += `<button type="button" class="fm-btn" data-fm="preview" data-kind="wake" ${busy ? 'disabled' : ''}>Wake ${esc(pc.hostname)}</button>`;
  if (state.message) body += `<p class="fm-msg ${state.message.bad ? 'bad' : 'ok'}" role="status">${esc(state.message.text)}</p>`;
  body += `<details class="fm-log" ${state.auditOpen ? 'open' : ''}><summary data-fm="audit">Audit log</summary>${state.audit ? auditList(state.audit) : state.auditError ? `<p class="fm-muted">${esc(state.auditError)}</p>` : '<p class="fm-muted">Loading…</p>'}</details>`;
  return head + body;
}

// ---- DOM wiring --------------------------------------------------------

function csrfHeaders() {
  const meta = document.querySelector('meta[name="apm-csrf"]');
  return meta?.content ? { 'X-APM-CSRF': meta.content } : {};
}

async function post(body) {
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...csrfHeaders() },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function injectStyles() {
  if (document.getElementById('fleet-management-style')) return;
  const s = document.createElement('style');
  s.id = 'fleet-management-style';
  s.textContent = `
.fm-root{display:grid;gap:10px;padding:14px;border:1px solid var(--line,#dfe3e9);border-radius:7px;background:var(--surface,#fff);color:var(--text,#151921)}
.fm-title{margin:0;font-size:1rem;font-weight:600}
.fm-root h4{margin:0 0 6px;font-size:.95rem}
.fm-muted{margin:0;color:var(--muted,#596577)}
.fm-root small{color:var(--muted,#596577)}
.fm-choose,.fm-ops,.fm-audit,.fm-files{list-style:none;margin:0;padding:0;display:grid;gap:6px}
.fm-choose li,.fm-op{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;padding:8px 0;border-top:1px solid var(--line,#dfe3e9)}
.fm-op>span{min-width:12rem;font-weight:500}
.fm-op.off>span{color:var(--muted,#596577);font-weight:400}
.fm-targets{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.fm-btn{font:inherit;padding:6px 12px;border-radius:5px;border:1px solid var(--line,#dfe3e9);background:var(--surface-2,#f1f4f9);color:var(--text,#151921);cursor:pointer}
.fm-btn:hover:not(:disabled){border-color:var(--accent,#1a4be0)}
.fm-btn:disabled{opacity:.5;cursor:not-allowed}
.fm-btn.danger{color:var(--bad,#b51d26);border-color:var(--bad,#b51d26)}
.fm-btn.ghost{background:transparent}
.fm-btn:focus-visible,.fm-input:focus-visible{outline:2px solid var(--accent,#1a4be0);outline-offset:2px}
.fm-preview{display:grid;gap:8px;padding:12px;border:1px solid var(--bad,#b51d26);border-radius:7px}
.fm-preview label{display:grid;gap:4px}
.fm-input{font:inherit;font-family:"Geist Mono",ui-monospace,monospace;padding:6px 8px;border-radius:5px;border:1px solid var(--line-strong,#c5ccd6);background:var(--surface,#fff);color:var(--text,#151921);max-width:20rem}
.fm-row{display:flex;gap:8px;flex-wrap:wrap}
.fm-files{font-family:"Geist Mono",ui-monospace,monospace;font-size:.85rem;color:var(--muted,#596577);margin-top:6px;gap:2px}
.fm-plan code,.fm-msg code{font-family:"Geist Mono",ui-monospace,monospace}
.fm-msg{margin:0}.fm-msg.ok,.fm-audit .ok{color:var(--ok,#047454)}.fm-msg.bad,.fm-audit .bad{color:var(--bad,#b51d26)}
.fm-log summary{cursor:pointer;color:var(--muted,#596577)}
.fm-audit li{display:flex;flex-wrap:wrap;gap:4px 10px;padding:4px 0;border-top:1px solid var(--line,#dfe3e9);font-size:.88rem}
.fm-audit time{font-family:"Geist Mono",ui-monospace,monospace;color:var(--muted,#596577)}
@media (max-width:600px){.fm-op>span{min-width:0;width:100%}}`;
  document.head.appendChild(s);
}

function stateFor(root) {
  let st = states.get(root);
  if (!st) {
    st = { ctx: null, preview: null, busy: false, message: null, audit: null, auditOpen: false, auditError: null, scope: null, key: '' };
    states.set(root, st);
    bind(root, st);
  }
  return st;
}

function paint(root, st, force = false) {
  const { snapshot, pcs, scope } = st.ctx;
  const pc = pcs.find((p) => p.id === scope);
  // Skip identical repaints so SSE updates never clobber a half-typed confirmation.
  const key = JSON.stringify([scope, snapshot?.fleet?.management?.machines?.[scope] ?? snapshot?.fleet?.management?.machines, pc?.extensions?.management, pc?.status, st.busy, !!st.preview, st.message, st.audit?.length, st.auditOpen, st.auditError, scope === 'all' ? pcs.map((p) => p.id + p.status) : 0]);
  if (!force && key === st.key) return;
  st.key = key;
  root.innerHTML = view({ snapshot, pcs, scope, state: st });
}

async function loadAudit(root, st) {
  try {
    st.audit = (await post({ op: 'audit', limit: 50 })).entries || [];
    st.auditError = null;
  } catch (err) {
    st.auditError = err.message;
  }
  paint(root, st);
}

function bind(root, st) {
  root.addEventListener('input', (e) => {
    if (e.target.dataset?.fm !== 'confirm-text' || !st.preview) return;
    st.preview.typed = e.target.value;
    const btn = root.querySelector('[data-fm="confirm"]');
    if (btn) btn.disabled = st.busy || e.target.value.trim() !== st.preview.confirmPhrase;
  });
  root.addEventListener('click', async (e) => {
    const el = e.target.closest('[data-fm]');
    if (!el || !root.contains(el)) return;
    const what = el.dataset.fm;
    const { scope, pcs, selectPC } = st.ctx;
    if (what === 'select') return selectPC?.(el.dataset.id);
    if (what === 'audit') {
      st.auditOpen = !el.parentElement.open;
      if (st.auditOpen) loadAudit(root, st);
      return;
    }
    if (what === 'cancel') {
      if (st.preview) post({ op: 'cancel', previewId: st.preview.previewId }).catch(() => {});
      st.preview = null;
      st.message = null;
      return paint(root, st, true);
    }
    if (what === 'preview') {
      const kind = el.dataset.kind;
      const pc = pcs.find((p) => p.id === scope);
      const op = pc?.extensions?.management?.ops?.[kind];
      const t = op?.targets?.[Number(el.dataset.i)];
      st.busy = true;
      st.message = null;
      paint(root, st, true);
      try {
        const res = await post({ op: 'preview', pcId: scope, kind, target: t === undefined ? undefined : targetValue(kind, t) });
        st.preview = { ...res, typed: '' };
      } catch (err) {
        st.message = { bad: true, text: err.message };
      }
      st.busy = false;
      paint(root, st, true);
      root.querySelector('[data-fm="confirm-text"]')?.focus();
      return;
    }
    if (what === 'confirm' && st.preview) {
      const pv = st.preview;
      st.busy = true;
      paint(root, st, true);
      try {
        const res = await post({ op: 'confirm', previewId: pv.previewId, pcId: scope, confirmText: pv.typed });
        const extra = res.removed !== undefined ? ` · removed ${res.removed}, freed ${fmtBytes(res.freed)}${res.skipped ? `, skipped ${res.skipped} changed` : ''}` : res.note ? ` · ${res.note}` : '';
        st.message = { bad: false, text: `${LABELS[pv.kind]}: ${res.outcome}${extra}` };
      } catch (err) {
        st.message = { bad: true, text: err.message };
      }
      st.preview = null;
      st.busy = false;
      if (st.auditOpen) loadAudit(root, st);
      paint(root, st, true);
    }
  });
}

export function render(root, ctx) {
  if (!root) return;
  if (ctx.view !== 'machine') {
    root.replaceChildren();
    return;
  }
  injectStyles();
  root.classList.add('fm-root');
  const st = stateFor(root);
  if (st.scope !== ctx.scope) {
    // Never carry a pending preview or result across machines.
    st.preview = null;
    st.message = null;
    st.audit = null;
    st.auditOpen = false;
    st.scope = ctx.scope;
  }
  st.ctx = ctx;
  if (st.preview && st.preview.expiresAt <= Date.now()) {
    st.preview = null;
    st.message = { bad: true, text: 'Preview expired; preview again.' };
  }
  paint(root, st);
}
