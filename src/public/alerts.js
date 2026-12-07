// Alerts sheet: history, push subscription and per-device categories.
const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

const sheet = $('alerts-sheet');
let categories = [];
let alerts = [];
let lastAlertsSig = '';
let chosen = null;
let registration = null;
let subscription = null;

const seenKey = 'apm-alerts-seen';
const lastSeen = () => { try { return Number(localStorage.getItem(seenKey)) || 0; } catch { return 0; } };
const markSeen = () => { try { localStorage.setItem(seenKey, String(Date.now())); } catch {} };

async function post(path, body) {
  const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok || !data.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function message(text, bad = false) {
  const el = $('push-message');
  el.className = `banner ${bad ? 'bad' : ''} ${text ? '' : 'hidden'}`;
  el.textContent = text;
}

function renderHistory() {
  const unread = alerts.filter((a) => a.at > lastSeen()).length;
  $('alerts-badge').textContent = unread > 99 ? '99+' : String(unread);
  $('alerts-badge').classList.toggle('hidden', !unread || sheet.open);
  const sig = alerts.length ? `${alerts.length}:${alerts[0].at}:${alerts[0].title}` : '0';
  if (sig === lastAlertsSig) return;
  lastAlertsSig = sig;
  $('alerts-list').innerHTML = alerts.length
    ? alerts.map((a) => `<div class="alert ${a.urgent ? 'urgent' : ''}">
        <div class="at-top"><b>${esc(a.title)}</b><time>${esc(new Date(a.at).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' }))}</time></div>
        <div class="at-body">${esc(a.body)}</div>
      </div>`).join('')
    : '<div class="empty">Nothing to report yet</div>';
}

function renderPush() {
  const status = $('push-status');
  const enable = $('btn-push-enable');
  const on = Boolean(subscription);
  $('push-on').classList.toggle('hidden', !on);
  enable.classList.toggle('hidden', on);
  enable.disabled = false;

  if (!supported || !window.isSecureContext) {
    enable.classList.add('hidden');
    status.textContent = isIos && !standalone
      ? 'To get notifications, tap Share in Safari, choose “Add to Home Screen”, then open the app from there.'
      : 'This browser cannot receive notifications. Open the app over HTTPS in a supported browser.';
  } else if (Notification.permission === 'denied') {
    enable.classList.add('hidden');
    status.textContent = 'Notifications are blocked. Allow them for this app in Settings.';
  } else {
    status.textContent = on ? 'Notifications are on for this device.' : 'Notifications are off for this device.';
  }

  $('push-categories').innerHTML = on
    ? categories.map((c) => `<label class="cat">
        <span><b>${esc(c.label)}</b><small>${esc(c.hint)}</small></span>
        <input type="checkbox" value="${esc(c.id)}" ${chosen?.includes(c.id) ? 'checked' : ''}>
      </label>`).join('')
    : '';
}

// Tell the server about the subscription. Also run on every open, so a server
// that lost or expired it recovers without any tapping.
async function sync(selected) {
  const data = await post('/api/push/subscribe', { subscription: subscription.toJSON(), categories: selected });
  chosen = data.categories;
}

const keyBytes = (b64u) => Uint8Array.from(atob(b64u.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

async function enable() {
  const button = $('btn-push-enable');
  button.disabled = true;
  message('');
  try {
    // iOS only shows the prompt when it is requested directly from the tap.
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
    if (sheet.open) markSeen();
    renderHistory();
  } catch {}
}

function open() {
  if (!sheet.open) sheet.showModal();
  markSeen();
  message('');
  renderHistory();
  renderPush();
  refresh().then(renderPush);
}

$('btn-alerts').addEventListener('click', open);
$('btn-alerts-close').addEventListener('click', () => sheet.close());
$('btn-push-enable').addEventListener('click', enable);
$('btn-push-test').addEventListener('click', async (e) => {
  e.target.disabled = true;
  try {
    await sync();
    await post('/api/push/test', { endpoint: subscription.endpoint });
    message('Test sent.');
  } catch (err) {
    message(err.message, true);
  } finally {
    e.target.disabled = false;
  }
});
$('btn-push-test-digest').addEventListener('click', async (e) => {
  e.target.disabled = true;
  try {
    await sync();
    await post('/api/push/test-digest', { endpoint: subscription.endpoint });
    message('Test digest sent.');
  } catch (err) {
    message(err.message, true);
  } finally {
    e.target.disabled = false;
  }
});
$('btn-push-disable').addEventListener('click', async () => {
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
$('push-categories').addEventListener('change', async () => {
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
      if (e.data?.type === 'open-alerts') open();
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
  if (location.hash === '#alerts') open();
}

init();
window.addEventListener('apm:alerts', (e) => {
  if (!e.detail?.alerts) return;
  ({ alerts, categories } = e.detail);
  if (sheet.open) markSeen();
  renderHistory();
});
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
