// Tabbed Alerts drawer (Activity | Settings), Web Push subscriptions, snooze, quiet hours, thresholds.
import { esc, fmtDateTime } from './fmt.js';

const $ = (id) => document.getElementById(id);

const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

const sheet = $('alerts-sheet');
let categories = [];
let alerts = [];
let lastAlertsSig = '';
let chosen = null;
let prefs = null;
let thresholds = [];
let overrides = {};
let activePane = 'activity';
const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
let registration = null;
let subscription = null;

const seenKey = 'apm-alerts-seen';
const lastSeen = () => { try { return Number(localStorage.getItem(seenKey)) || 0; } catch { return 0; } };
const markSeen = () => { try { localStorage.setItem(seenKey, String(Date.now())); } catch {} };

async function post(path, body) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok || !data.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function message(text, bad = false) {
  const el = $('push-message');
  if (!el) return;
  el.className = `banner ${bad ? 'bad' : 'ok'} ${text ? '' : 'hidden'}`;
  el.textContent = text;
}

function setPane(name) {
  activePane = name;
  for (const b of document.querySelectorAll('#alerts-tabs button[data-atab]')) {
    b.classList.toggle('active', b.dataset.atab === name);
  }
  $('alerts-pane-activity')?.classList.toggle('hidden', name !== 'activity');
  $('alerts-pane-settings')?.classList.toggle('hidden', name !== 'settings');
}

const filters = { q: '', cat: '', span: 0 };

function visibleAlerts() {
  const q = filters.q.trim().toLowerCase();
  const cutoff = filters.span ? Date.now() - filters.span : 0;
  return alerts.filter((a) =>
    (!filters.cat || a.category === filters.cat) &&
    a.at >= cutoff &&
    (!q || `${a.title} ${a.body}`.toLowerCase().includes(q))
  );
}

function updateBadges(unread) {
  const txt = unread > 99 ? '99+' : String(unread);
  const hide = !unread || sheet?.open;
  for (const id of ['alerts-badge', 'alerts-badge-sm']) {
    const el = $(id);
    if (!el) continue;
    el.textContent = txt;
    el.classList.toggle('hidden', hide);
  }
}

function renderHistory(force = false) {
  const unread = alerts.filter((a) => a.at > lastSeen()).length;
  updateBadges(unread);

  const sig = `${alerts.length ? `${alerts.length}:${alerts[0].at}:${alerts[0].title}` : '0'}|${filters.q}|${filters.cat}|${filters.span}`;
  if (sig === lastAlertsSig && !force) return;
  lastAlertsSig = sig;

  const shown = visibleAlerts();
  const host = $('alerts-list');
  if (!host) return;
  host.innerHTML = shown.length
    ? shown.map((a) => `<div class="alert ${a.urgent ? 'urgent' : ''} ${a.suppressed ? 'suppressed' : ''}">
        <div class="at-top"><b>${esc(a.title)}</b><time>${esc(fmtDateTime(a.at))}</time></div>
        <div class="at-body">${esc(a.body)}${a.suppressed ? ` <span class="tag">${esc(a.suppressed)}</span>` : ''}</div>
      </div>`).join('')
    : `<div class="empty">${alerts.length ? 'No matching alerts' : 'No alerts recorded'}</div>`;
}

function renderFilters() {
  const catSel = $('alerts-cat');
  const snoozeSel = $('snooze-category');
  if (!catSel || !snoozeSel) return;
  if (catSel.options.length !== categories.length + 1) {
    catSel.innerHTML = `<option value="">All categories</option>${categories.map((c) => `<option value="${esc(c.id)}">${esc(c.label)}</option>`).join('')}`;
    catSel.value = filters.cat;
    snoozeSel.innerHTML = `<option value="all">All categories</option>${categories.map((c) => `<option value="${esc(c.id)}">${esc(c.label)}</option>`).join('')}`;
  }
}

function renderControls() {
  const on = Boolean(subscription) && Boolean(prefs);
  $('push-controls')?.classList.toggle('hidden', !on);
  if (!on) return;
  const q = prefs.quietHours;
  $('quiet-enabled').checked = q.enabled;
  $('quiet-start').value = q.start;
  $('quiet-end').value = q.end;
  $('quiet-bypass').checked = q.bypassCritical;

  const names = Object.fromEntries([['all', 'All'], ...categories.map((c) => [c.id, c.label])]);
  const active = Object.entries(prefs.snoozes || {}).filter(([, until]) => until > Date.now());
  $('snooze-active').innerHTML = active.length
    ? active.map(([id, until]) => `<div class="setting-row"><span class="muted">${esc(names[id] || id)} until ${esc(fmtDateTime(until))}</span><button type="button" class="btn ghost xs" data-unsnooze="${esc(id)}">Clear</button></div>`).join('')
    : '';
}

function renderThresholds() {
  const form = $('thresholds-form');
  if (!form) return;
  form.innerHTML = thresholds.map((t) => {
    const v = overrides[t.id] || t;
    return `<div class="field"><span>${esc(t.label)}</span><span class="pair">
      <input class="input sm num" type="number" step="any" inputmode="decimal" data-thr="${esc(t.id)}" data-k="high" value="${v.high}" title="Alert at" aria-label="${esc(t.label)} alert at">
      <span class="faint">/</span>
      <input class="input sm num" type="number" step="any" inputmode="decimal" data-thr="${esc(t.id)}" data-k="low" value="${v.low}" title="Clear below" aria-label="${esc(t.label)} clear below">
      <span class="muted small">${esc(t.unit)}</span></span></div>`;
  }).join('');
}

function renderPush() {
  const status = $('push-status');
  const enableBtn = $('btn-push-enable');
  const on = Boolean(subscription);
  $('push-on')?.classList.toggle('hidden', !on);
  enableBtn?.classList.toggle('hidden', on);
  if (enableBtn) enableBtn.disabled = false;

  if (!supported || !window.isSecureContext) {
    enableBtn?.classList.add('hidden');
    status.textContent = isIos && !standalone
      ? 'Add to Home Screen in Safari to enable push.'
      : 'Requires HTTPS in a supported browser.';
  } else if (Notification.permission === 'denied') {
    enableBtn?.classList.add('hidden');
    status.textContent = 'Blocked in browser settings.';
  } else {
    status.textContent = on ? 'Enabled on this device' : 'Off on this device';
  }

  renderControls();
  const catHost = $('push-categories');
  if (catHost) {
    catHost.classList.toggle('hidden', !on);
    catHost.innerHTML = on
      ? categories.map((c) => `<label class="cat">
          <span><b>${esc(c.label)}</b><small>${esc(c.hint)}</small></span>
          <input type="checkbox" class="switch" value="${esc(c.id)}" ${chosen?.includes(c.id) ? 'checked' : ''}>
        </label>`).join('')
      : '';
  }
}

async function sync(selected) {
  const data = await post('/api/push/subscribe', { subscription: subscription.toJSON(), categories: selected });
  chosen = data.categories;
  prefs = { quietHours: data.quietHours, snoozes: data.snoozes };
}

const keyBytes = (b64u) => Uint8Array.from(atob(b64u.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

async function enable() {
  const button = $('btn-push-enable');
  button.disabled = true;
  message('');
  try {
    if ((await Notification.requestPermission()) !== 'granted') return;
    const { publicKey } = await (await fetch('/api/push/key')).json();
    registration = await navigator.serviceWorker.ready;
    subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
    await sync();
  } catch (err) {
    message(err.message, true);
  } finally {
    renderPush();
  }
}

async function refresh() {
  try {
    const data = await (await fetch('/api/alerts', { cache: 'no-store' })).json();
    ({ alerts, categories } = data);
    thresholds = data.thresholds || thresholds;
    overrides = data.overrides || {};
    if (sheet?.open) markSeen();
    renderFilters();
    if (!sheet?.open || !$('thresholds-box')?.open) renderThresholds();
    renderHistory();
  } catch {}
}

export function openAlerts(pane = null) {
  if (!sheet) return;
  if (pane) setPane(pane);
  if (!sheet.open) sheet.showModal();
  markSeen();
  message('');
  renderHistory();
  renderPush();
  refresh().then(renderPush);
}

async function savePrefs(path, body) {
  try {
    const data = await post(path, { endpoint: subscription.endpoint, tz, ...body });
    prefs = { quietHours: data.quietHours, snoozes: data.snoozes };
    message('Saved');
  } catch (err) {
    message(err.message, true);
  }
  renderControls();
}

async function saveThresholds(body) {
  try {
    const data = await post('/api/push/thresholds', body);
    thresholds = data.thresholds;
    overrides = data.overrides;
    renderThresholds();
    message('Thresholds updated');
  } catch (err) {
    message(err.message, true);
  }
}

// Wire controls
$('alerts-tabs')?.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-atab]');
  if (b) setPane(b.dataset.atab);
});

sheet?.addEventListener('click', (e) => {
  if (e.target === sheet) sheet.close();
});

$('btn-alerts')?.addEventListener('click', () => openAlerts());
$('btn-top-alerts')?.addEventListener('click', () => openAlerts());
$('btn-alerts-close')?.addEventListener('click', () => sheet?.close());
$('btn-push-enable')?.addEventListener('click', enable);

$('btn-snooze')?.addEventListener('click', () =>
  savePrefs('/api/push/snooze', { category: $('snooze-category').value, until: $('snooze-for').value })
);
$('snooze-active')?.addEventListener('click', (e) => {
  const id = e.target.dataset?.unsnooze;
  if (id) savePrefs('/api/push/snooze', { category: id, until: 'off' });
});
$('quiet-form')?.addEventListener('submit', (e) => {
  e.preventDefault();
  savePrefs('/api/push/prefs', {
    quietHours: {
      enabled: $('quiet-enabled').checked,
      start: $('quiet-start').value,
      end: $('quiet-end').value,
      tz,
      bypassCritical: $('quiet-bypass').checked,
    },
  });
});

$('btn-thr-save')?.addEventListener('click', () => {
  const values = {};
  for (const i of document.querySelectorAll('#thresholds-form input')) {
    (values[i.dataset.thr] ||= {})[i.dataset.k] = i.value;
  }
  saveThresholds({ values });
});
$('btn-thr-reset')?.addEventListener('click', () => saveThresholds({ reset: true }));

$('alerts-search')?.addEventListener('input', (e) => { filters.q = e.target.value; renderHistory(); });
$('alerts-cat')?.addEventListener('change', (e) => { filters.cat = e.target.value; renderHistory(); });
$('alerts-time')?.addEventListener('change', (e) => { filters.span = Number(e.target.value); renderHistory(); });

$('btn-push-test')?.addEventListener('click', async (e) => {
  e.target.disabled = true;
  try {
    await sync();
    await post('/api/push/test', { endpoint: subscription.endpoint });
    message('Test push sent');
  } catch (err) {
    message(err.message, true);
  } finally {
    e.target.disabled = false;
  }
});

$('btn-push-test-digest')?.addEventListener('click', async (e) => {
  e.target.disabled = true;
  try {
    await sync();
    await post('/api/push/test-digest', { endpoint: subscription.endpoint });
    message('Test digest sent');
  } catch (err) {
    message(err.message, true);
  } finally {
    e.target.disabled = false;
  }
});

$('btn-push-disable')?.addEventListener('click', async () => {
  try {
    await post('/api/push/unsubscribe', { endpoint: subscription.endpoint }).catch(() => {});
    await subscription.unsubscribe();
    subscription = null;
    message('');
  } catch (err) {
    message(err.message, true);
  }
  renderPush();
});

$('push-categories')?.addEventListener('change', async () => {
  const selected = [...document.querySelectorAll('#push-categories input:checked')].map((i) => i.value);
  try {
    await sync(selected);
    message('');
  } catch (err) {
    message(err.message, true);
    renderPush();
  }
});

async function init() {
  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (e.data?.type === 'open-alerts') openAlerts('activity');
      else if (e.data?.type === 'alerts-changed') refresh();
    });
    try {
      registration = await navigator.serviceWorker.register('/sw.js');
      if (supported && Notification.permission === 'granted') {
        subscription = await registration.pushManager.getSubscription();
        if (subscription) await sync();
      }
    } catch (err) {
      console.error(err);
    }
  }
  await refresh();
  if (location.hash === '#alerts') openAlerts('activity');
}

init();
window.addEventListener('apm:alerts', (e) => {
  if (!e.detail?.alerts) return;
  ({ alerts, categories } = e.detail);
  if (sheet?.open) markSeen();
  renderHistory();
});
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
