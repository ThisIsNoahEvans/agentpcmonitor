// notify() for fleet modules: Web Push to the devices already subscribed through
// the Alerts sheet. It reuses the notifier's keys and device list read-only, and
// honours each device's categories, snoozes and quiet hours.
import { suppressionReason } from '../notify/delivery.js';
import { CATEGORIES } from '../notify/rules.js';
import { readJson } from '../notify/store.js';
import { sendPush } from '../notify/webpush.js';

const CATEGORY_IDS = new Set(CATEGORIES.map((c) => c.id));
const MAX_PER_HOUR = 30;

function clip(value, max) {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

export function createFleetNotify({ read = readJson, send = sendPush, now = Date.now, log = console.error } = {}) {
  const sentAt = new Map(); // module -> timestamps in the last hour

  return function notifyFor(name) {
    return async function notify(message = {}) {
      const title = clip(message.title, 120);
      if (!title) throw new Error('notify needs a title');
      const at = now();
      const recent = (sentAt.get(name) || []).filter((t) => at - t < 3_600_000);
      if (recent.length >= MAX_PER_HOUR) return { ok: false, sent: 0, error: 'rate limited' };
      recent.push(at);
      sentAt.set(name, recent);

      const category = CATEGORY_IDS.has(message.category) ? message.category : 'system';
      const urgent = message.urgent === true;
      const payload = {
        title,
        body: clip(message.body, 500),
        tag: `fleet-${name}-${clip(message.tag, 80) || 'note'}`,
        urgent,
        ...(typeof message.url === 'string' && message.url.startsWith('/') && !message.url.startsWith('//') ? { url: message.url.slice(0, 300) } : {}),
      };
      const [vapid, devices] = await Promise.all([read('vapid.json', null), read('subscriptions.json', [])]);
      if (!vapid || !Array.isArray(devices)) return { ok: false, sent: 0, error: 'push is not set up' };
      const targets = devices.filter((d) => d?.categories?.includes(category) && !suppressionReason(d, { category, urgent }, at));
      let sent = 0;
      await Promise.all(targets.map(async (d) => {
        try {
          const r = await send(d.subscription, payload, {
            vapid,
            subject: process.env.VAPID_SUBJECT || d.origin || 'https://example.com',
            urgency: urgent ? 'high' : 'normal',
          });
          if (r?.ok) sent += 1;
        } catch (err) {
          log(`[fleet] ${name} push failed: ${err.message}`);
        }
      }));
      return { ok: true, sent };
    };
  };
}
