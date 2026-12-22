// Fleet agents view: one inbox, activity timeline and signal map for every machine.
// Loaded by the app shell; renders into a root it owns, for the Overview and Agents
// views only. Everything is built with textContent, so remote names, titles and links
// can never inject markup, and only http(s) links are followed.

const KIND_LABEL = { approval: 'Approval', question: 'Question', input: 'Needs you', stalled: 'Stalled', failed: 'Failed' };
const SIGNALS = [
  ['input', 'Needs you'], ['stalled', 'Stalled'], ['completion', 'Completion'], ['disconnect', 'Disconnect'],
  ['memory', 'Memory'], ['thermal', 'Thermal'], ['disk', 'Disk'], ['battery', 'Battery'],
];
const TYPE_FILTERS = [
  ['all', 'All', null],
  ['input', 'Needs you', ['approval', 'question', 'input', 'reminder', 'resolved']],
  ['runs', 'Runs', ['started', 'finished', 'failed']],
  ['stalled', 'Stalled', ['stalled']],
  ['connection', 'Connection', ['offline', 'online']],
  ['resources', 'Resources', ['memory', 'thermal', 'disk', 'battery']],
];
const SNOOZE_CHOICES = [['1h', '1 hour'], ['4h', '4 hours'], ['tomorrow', 'Until tomorrow']];

export function safeLink(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch { return null; }
}

export function ago(ms, now = Date.now()) {
  if (!Number.isFinite(ms)) return 'time unknown';
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
}

function el(doc, tag, props = {}, ...kids) {
  const node = doc.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'text') node.textContent = v;
    else if (k === 'class') node.className = v;
    else if (k === 'on') for (const [ev, fn] of Object.entries(v)) node.addEventListener(ev, fn);
    else if (k === 'attrs') for (const [a, val] of Object.entries(v)) node.setAttribute(a, val);
    else node[k] = v;
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) node.append(typeof kid === 'string' ? doc.createTextNode(kid) : kid);
  return node;
}

function link(doc, url, text) {
  const href = safeLink(url);
  return href ? el(doc, 'a', { href, target: '_blank', rel: 'noopener noreferrer', text }) : null;
}

// Like append, but skips empty slots (a real append would print "null").
const put = (parent, ...kids) => parent.append(...kids.flat().filter((k) => k != null && k !== false));

const badge = (doc, cls, text, title) => el(doc, 'span', { class: `fa-badge ${cls}`, text, title: title || '' });

// --- per-root state ----------------------------------------------------------

const states = new WeakMap();
function stateOf(root) {
  let s = states.get(root);
  if (!s) {
    s = { filter: 'all', more: false, canEdit: null, editError: '', sections: {}, sigs: {}, form: {}, preview: '', busy: false };
    states.set(root, s);
  }
  return s;
}

async function post(body) {
  try {
    const res = await fetch('/api/fleet/agents', {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    if (data && typeof data === 'object') return data;
    return { ok: false, error: `Request failed (${res.status})` };
  } catch (err) {
    return { ok: false, error: `Could not reach the monitor: ${err.message}` };
  }
}

// --- sections ------------------------------------------------------------------

function inScope(list, ids) {
  return (list || []).filter((x) => ids.has(String(x.pcId ?? x.id)));
}

function counts(data, ids) {
  const inbox = inScope(data.inbox, ids);
  const live = inbox.filter((i) => !i.stale);
  const machines = inScope(data.machines, ids);
  return {
    inbox, machines,
    needs: live.filter((i) => ['approval', 'question', 'input'].includes(i.kind)).length,
    stalled: live.filter((i) => i.kind === 'stalled').length,
    failed: live.filter((i) => i.kind === 'failed').length,
    down: machines.filter((m) => m.status === 'offline' || m.status === 'stale').length,
    running: machines.reduce((n, m) => n + (m.counts?.running || 0), 0),
    noT3: machines.filter((m) => m.status === 'online' && !m.counts),
  };
}

function kpis(doc, c) {
  const k = (n, label, hot) => el(doc, 'span', { class: `fa-kpi${hot && n ? ' hot' : ''}` }, el(doc, 'b', { text: String(n) }), label);
  return el(doc, 'div', { class: 'fa-kpis' },
    k(c.needs, 'need you', true), k(c.stalled, 'stalled', true), k(c.failed, 'failed', true),
    k(c.running, 'running'), k(c.down, c.down === 1 ? 'PC not responding' : 'PCs not responding', true));
}

function inboxList(doc, c, { canEdit, ctx, limit }) {
  if (!c.machines.length) return el(doc, 'p', { class: 'fa-empty', text: 'No machines in this view.' });
  const items = c.inbox.slice(0, limit);
  const notes = [];
  if (c.noT3.length) notes.push(el(doc, 'p', { class: 'fa-note', text: `No T3 data from ${c.noT3.map((m) => m.name).join(', ')}, so nothing is known about their agents.` }));
  if (!items.length) {
    return el(doc, 'div', {}, el(doc, 'p', { class: 'fa-empty', text: c.noT3.length === c.machines.length ? 'Agent activity is unavailable for every machine here.' : 'Nothing is waiting on you.' }), notes);
  }
  const list = el(doc, 'ul', { class: 'fa-list' });
  for (const i of items) {
    const href = safeLink(i.url);
    const open = href ? link(doc, href, 'Open in T3') : el(doc, 'small', { class: 'fa-nolink', text: 'No T3 link available' });
    const who = c.machines.length > 1 || ctx.scope === 'all' ? ` · ${i.pcName}` : '';
    const where = [i.project, i.title].filter(Boolean).join(' · ');
    list.append(el(doc, 'li', { class: `fa-row${i.stale ? ' stale' : ''}` },
      badge(doc, i.kind, KIND_LABEL[i.kind] || i.kind),
      el(doc, 'div', { class: 'fa-main' },
        el(doc, 'strong', { text: where || 'Untitled thread' }),
        el(doc, 'div', {}, el(doc, 'small', { text: `${i.detail || ''}${who}${i.since ? ` · ${ago(i.since, ctx.now)}` : ''}${i.stale ? ' · last known, PC not responding' : ''}` }))),
      el(doc, 'div', {}, open,
        i.kind === 'failed' && canEdit ? [' ', el(doc, 'button', { class: 'btn', type: 'button', text: 'Dismiss', on: { click: () => ctx.act({ op: 'ack', id: i.id }) } })] : null)));
  }
  return el(doc, 'div', {}, list, c.inbox.length > limit ? el(doc, 'p', { class: 'fa-note', text: `${c.inbox.length - limit} more in the Agents view.` }) : null, notes);
}

function timelineEvents(data, ids, filter) {
  const types = TYPE_FILTERS.find(([id]) => id === filter)?.[2];
  return inScope(data.timeline, ids).filter((e) => !types || types.includes(e.type));
}

function strip(doc, events, now) {
  const buckets = Array.from({ length: 24 }, () => ({ n: 0, level: '' }));
  for (const e of events) {
    const back = Math.floor((now - e.at) / 3_600_000);
    if (back < 0 || back > 23) continue;
    const b = buckets[23 - back];
    b.n += 1;
    if (e.severity === 'critical') b.level = 'critical';
    else if (e.severity === 'warn' && b.level !== 'critical') b.level = 'warn';
  }
  const cells = buckets.map((b, i) => el(doc, 'i', {
    class: b.level || (b.n > 2 ? 'n2' : b.n ? 'n1' : ''), title: `${23 - i === 0 ? 'This hour' : `${23 - i}h ago`}: ${b.n} event${b.n === 1 ? '' : 's'}`,
  }));
  return el(doc, 'div', { class: 'fa-strip', attrs: { role: 'img', 'aria-label': 'Events per hour over the last 24 hours' } }, cells);
}

function timelineList(doc, data, ids, st, ctx, limit) {
  const all = timelineEvents(data, ids, 'all');
  const events = timelineEvents(data, ids, st.filter);
  const root = el(doc, 'div', {});
  if (limit > 8) {
    put(root, el(doc, 'div', { class: 'fa-chips' }, TYPE_FILTERS.map(([id, label]) => el(doc, 'button', {
      class: 'btn', type: 'button', text: label, attrs: { 'aria-pressed': String(st.filter === id) },
      on: { click: () => { st.filter = id; ctx.redraw(); } },
    }))), strip(doc, all, ctx.now));
  }
  if (!events.length) {
    root.append(el(doc, 'p', { class: 'fa-empty', text: all.length ? 'No events match this filter.' : 'No activity recorded yet.' }));
    return root;
  }
  const shown = events.slice(0, st.more ? 150 : limit);
  const list = el(doc, 'ul', { class: 'fa-list' });
  for (const e of shown) {
    const open = link(doc, e.url, 'Open');
    list.append(el(doc, 'li', { class: 'fa-row' },
      badge(doc, e.severity === 'critical' ? 'critical' : e.severity === 'warn' ? 'warn' : '', e.type),
      el(doc, 'div', { class: 'fa-main' }, el(doc, 'strong', { text: e.title }), e.detail ? el(doc, 'div', {}, el(doc, 'small', { text: e.detail })) : null),
      el(doc, 'div', {}, el(doc, 'small', { text: ago(e.at, ctx.now), title: new Date(e.at).toLocaleString() }), open ? [' ', open] : null)));
  }
  root.append(list);
  if (events.length > shown.length && limit > 8) {
    root.append(el(doc, 'button', { class: 'btn', type: 'button', text: `Show more (${events.length - shown.length})`, on: { click: () => { st.more = true; ctx.redraw(); } } }));
  }
  return root;
}

const READ_LABEL = { memory: 'Memory', thermal: 'Thermal', disk: 'Disk', battery: 'Battery' };

function machineTable(doc, c, ctx) {
  if (!c.machines.length) return el(doc, 'p', { class: 'fa-empty', text: 'No machines in this view.' });
  const rows = c.machines.map((m) => {
    const name = ctx.selectPC ? el(doc, 'button', { class: 'fa-link', type: 'button', text: m.name, on: { click: () => ctx.selectPC(m.id) } }) : el(doc, 'strong', { text: m.name });
    const activity = !m.counts ? el(doc, 'small', { text: m.status === 'online' ? 'T3 data unavailable' : 'Unknown while not responding' })
      : el(doc, 'span', { text: `${m.counts.running} running · ${m.counts.waiting} waiting${m.counts.stalled ? ` · ${m.counts.stalled} stalled` : ''}` });
    const reads = Object.keys(READ_LABEL).map((k) => {
      const r = m.readings?.[k];
      const state = r?.state || 'unavailable';
      return badge(doc, state, `${READ_LABEL[k]}: ${r ? (state === 'ok' ? 'fine' : state) : m.status === 'online' ? 'unavailable' : 'unknown'}`, r?.text || m.signals?.[k]?.note || '');
    });
    const support = el(doc, 'details', {},
      el(doc, 'summary', { text: 'Signal support' }),
      el(doc, 'div', { class: 'fa-signals' }, SIGNALS.map(([k, label]) => {
        const s = m.signals?.[k] || { state: 'unavailable', note: 'No information' };
        return badge(doc, s.state, `${label}: ${s.state}`, s.note);
      })));
    return el(doc, 'tr', {},
      el(doc, 'td', { class: 'lead' }, name, el(doc, 'div', {}, el(doc, 'small', { text: `${m.status}${m.platform ? ` · ${m.platform}` : ''}${m.local ? ' · this monitor' : ''}` }))),
      el(doc, 'td', { attrs: { 'data-label': 'Agents' } }, activity),
      el(doc, 'td', { class: 'wide' }, el(doc, 'div', { class: 'fa-signals' }, reads), support));
  });
  return el(doc, 'div', {}, el(doc, 'table', { class: 'data fa-table' },
    el(doc, 'thead', {}, el(doc, 'tr', {}, el(doc, 'th', { text: 'Machine' }), el(doc, 'th', { text: 'Agents' }), el(doc, 'th', { text: 'Warnings' }))),
    el(doc, 'tbody', {}, rows)));
}

function alertsLog(doc, data, ids, ctx) {
  const alerts = inScope(data.alerts, ids).slice(0, 15);
  if (!alerts.length) return el(doc, 'p', { class: 'fa-empty', text: 'No notifications yet.' });
  const STATUS = { sent: 'Sent', failed: 'Failed to send', held: 'Held', covered: 'Sent by host', queued: 'Queued', 'not-sent': 'Not sent' };
  const list = el(doc, 'ul', { class: 'fa-list' });
  for (const a of alerts) {
    list.append(el(doc, 'li', { class: 'fa-row' },
      badge(doc, a.status === 'failed' ? 'critical' : a.status === 'held' ? 'warn' : '', STATUS[a.status] || a.status, a.reason || ''),
      el(doc, 'div', { class: 'fa-main' }, el(doc, 'strong', { text: a.title }), a.reason ? el(doc, 'div', {}, el(doc, 'small', { text: a.reason })) : null),
      el(doc, 'small', { text: ago(a.at, ctx.now), title: new Date(a.at).toLocaleString() })));
  }
  return list;
}

// --- settings -------------------------------------------------------------------

function settingsForm(doc, data, ids, st, ctx) {
  const s = data.settings;
  if (!s) return el(doc, 'p', { class: 'fa-empty', text: 'Settings unavailable.' });
  const can = st.canEdit === true;
  const note = (text, bad) => el(doc, 'p', { class: `fa-note${bad ? ' bad' : ''}`, text });
  const out = el(doc, 'div', { class: 'fa-form' });
  if (st.canEdit === false) put(out, note(st.editError || 'Read-only: an admin is needed to change notification settings.'));
  if (st.canEdit === null) put(out, note('Checking permissions…'));

  const q = s.quiet || {};
  const qEnabled = el(doc, 'input', { type: 'checkbox', checked: Boolean(q.enabled), disabled: !can });
  const qStart = el(doc, 'input', { type: 'time', value: q.start || '22:00', disabled: !can });
  const qEnd = el(doc, 'input', { type: 'time', value: q.end || '07:00', disabled: !can });
  const qTz = el(doc, 'input', { type: 'text', value: q.tz || 'UTC', size: 18, disabled: !can, attrs: { 'aria-label': 'Time zone' } });
  const qCritical = el(doc, 'input', { type: 'checkbox', checked: q.bypassCritical !== false, disabled: !can });
  const qInput = el(doc, 'input', { type: 'checkbox', checked: Boolean(s.bypassInput), disabled: !can });
  put(out, 
    el(doc, 'h3', { text: 'Quiet hours' }),
    el(doc, 'label', {}, qEnabled, 'Hold ordinary alerts between', qStart, 'and', qEnd, qTz),
    el(doc, 'label', {}, qCritical, 'Let critical warnings through (disk full, memory exhausted, overheating)'),
    el(doc, 'label', {}, qInput, 'Let approvals and questions through'),
    can ? el(doc, 'div', {}, el(doc, 'button', {
      class: 'btn', type: 'button', text: 'Save quiet hours', on: {
        click: async () => {
          const a = await ctx.act({ op: 'quiet', quiet: { enabled: Boolean(qEnabled.checked), start: qStart.value, end: qEnd.value, tz: qTz.value.trim(), bypassCritical: Boolean(qCritical.checked) } });
          if (a.ok) await ctx.act({ op: 'bypass', bypassInput: Boolean(qInput.checked) });
        },
      },
    })) : null);

  const m = s.summaries?.morning || {};
  const o = s.summaries?.overnight || {};
  const mEnabled = el(doc, 'input', { type: 'checkbox', checked: m.enabled !== false, disabled: !can });
  const mTime = el(doc, 'input', { type: 'time', value: m.time || '08:00', disabled: !can });
  const oEnabled = el(doc, 'input', { type: 'checkbox', checked: o.enabled !== false, disabled: !can });
  put(out, 
    el(doc, 'h3', { text: 'Summaries' }),
    el(doc, 'label', {}, mEnabled, 'Morning summary at', mTime, el(doc, 'small', { text: `(${m.tz || 'UTC'})` })),
    el(doc, 'label', {}, oEnabled, 'Overnight summary when quiet hours end'),
    el(doc, 'div', {},
      can ? [el(doc, 'button', { class: 'btn', type: 'button', text: 'Save summaries', on: { click: () => ctx.act({ op: 'summaries', morning: { enabled: Boolean(mEnabled.checked), time: mTime.value, tz: m.tz }, overnight: { enabled: Boolean(oEnabled.checked) } }) } }), ' '] : null,
      el(doc, 'button', { class: 'btn', type: 'button', text: 'Preview summary', on: { click: async () => { const r = await post({ op: 'summary-preview' }); st.preview = r.ok ? `${r.summary.title}\n${r.summary.body}` : r.error || 'Preview failed'; ctx.redraw(true); } } })),
    st.preview ? el(doc, 'pre', { class: 'fa-pre', text: st.preview }) : null);

  const targets = [['all', 'All alerts'], ...(data.categories || []).map((c) => [c.id, c.label]), ...inScope(data.machines, ids).map((x) => [`pc:${x.id}`, x.name])];
  const target = el(doc, 'select', { disabled: !can, attrs: { 'aria-label': 'Snooze target' } }, targets.map(([v, label]) => el(doc, 'option', { value: v, text: label })));
  if (ids.size === 1) { const only = [...ids][0]; if (targets.some(([v]) => v === `pc:${only}`)) target.value = `pc:${only}`; }
  const active = Object.entries(s.snoozes || {}).filter(([, until]) => until > ctx.now);
  put(out, 
    el(doc, 'h3', { text: 'Snooze' }),
    el(doc, 'div', { class: 'fa-chips' }, target,
      SNOOZE_CHOICES.map(([v, label]) => el(doc, 'button', { class: 'btn', type: 'button', text: label, disabled: !can, on: { click: () => ctx.act({ op: 'snooze', target: target.value, until: v, tz: Intl.DateTimeFormat().resolvedOptions().timeZone }) } }))),
    active.length ? el(doc, 'ul', { class: 'fa-list' }, active.map(([key, until]) => {
      const label = targets.find(([v]) => v === key)?.[1] || key;
      return el(doc, 'li', { class: 'fa-row' }, badge(doc, 'warn', 'Snoozed'), el(doc, 'span', { text: `${label} until ${new Date(until).toLocaleString()}` }),
        can ? el(doc, 'button', { class: 'btn', type: 'button', text: 'Resume', on: { click: () => ctx.act({ op: 'snooze', target: key, until: 'off' }) } }) : el(doc, 'span'));
    })) : el(doc, 'p', { class: 'fa-note', text: 'Nothing is snoozed.' }));
  return out;
}

// --- render ----------------------------------------------------------------------

function card(doc, title, meta, body) {
  return el(doc, 'section', { class: 'fa-card' },
    el(doc, 'div', { class: 'fa-head' }, el(doc, 'h2', { text: title }), meta ? el(doc, 'span', { class: 'fa-meta', text: meta }) : null), body);
}

// Replace a section's content only when its own signature changed (and never
// while the person is typing in it), so live updates do not eat form input.
function paint(st, name, parent, sig, build, { skipWhileFocused = false, section = null } = {}) {
  let slot = st.sections[name];
  if (!slot) {
    slot = parent.ownerDocument.createElement('div');
    slot.className = `fa-part fa-${name}`;
    if (section) slot.setAttribute('data-in', section);
    st.sections[name] = slot;
  }
  if (slot.parentNode !== parent) parent.append(slot);
  if (st.sigs[name] === sig) return;
  const focused = skipWhileFocused && slot.contains?.(slot.ownerDocument.activeElement) && slot.ownerDocument.activeElement !== slot.ownerDocument.body;
  if (focused) return;
  st.sigs[name] = sig;
  slot.replaceChildren(build());
}

export function render(root, { snapshot, pcs, scope, view, selectPC } = {}) {
  const doc = root.ownerDocument;
  const st = stateOf(root);
  if (view !== 'overview' && view !== 'agents') {
    root.replaceChildren();
    st.sections = {};
    st.sigs = {};
    return;
  }
  const data = snapshot?.fleet?.agents;
  const list = Array.isArray(pcs) ? pcs : [];
  const ids = new Set(list.map((p) => String(p.id)));
  const now = Date.now();
  const minute = Math.floor(now / 60_000);

  if (!st.frame || st.frame.view !== view) {
    root.replaceChildren();
    st.sections = {};
    st.sigs = {};
    st.frame = { view, node: el(doc, 'div', { class: 'fa' }) };
    root.append(st.frame.node);
  }
  const frame = st.frame.node;

  const ctx = {
    now, scope, selectPC: typeof selectPC === 'function' ? selectPC : null,
    redraw: (force) => { if (force) st.sigs = {}; render(root, { snapshot, pcs, scope, view, selectPC }); },
    async act(body) {
      const r = await post(body);
      if (!r.ok) { st.editError = r.error || 'That did not work'; if (/admin/i.test(st.editError)) st.canEdit = false; }
      else st.editError = '';
      // The new settings arrive with the next snapshot; show them straight away too.
      if (r.ok && r.settings && data) data.settings = r.settings;
      st.sigs = {};
      render(root, { snapshot, pcs, scope, view, selectPC });
      return r;
    },
  };

  if (st.canEdit === null && view === 'agents' && !st.asked) {
    st.asked = true;
    post({ op: 'state' }).then((r) => {
      st.canEdit = r.ok ? r.canEdit === true : false;
      if (!r.ok) st.editError = r.error || 'Settings are unavailable.';
      st.sigs = {};
      render(root, { snapshot, pcs, scope, view, selectPC });
    });
  }

  if (!data) {
    paint(st, 'missing', frame, `missing:${view}`, () => card(doc, 'Agents', null,
      el(doc, 'p', { class: 'fa-empty', text: 'Fleet agent data is unavailable. The agents module has not reported yet or is not running on the monitor.' })));
    return;
  }
  if (st.sections.missing) {
    st.sections.missing.remove?.();
    delete st.sections.missing;
    delete st.sigs.missing;
  }
  const c = counts(data, ids);
  const canEdit = st.canEdit === true;
  const base = JSON.stringify([view, [...ids].sort(), minute, canEdit]);

  if (view === 'overview') {
    paint(st, 'overview', frame, `${base}${JSON.stringify([c.inbox, c.machines, data.timeline?.slice(0, 5)])}`, () => card(doc, scope === 'all' ? 'Agents across your PCs' : 'Agents on this PC', null,
      el(doc, 'div', {}, kpis(doc, c),
        el(doc, 'h3', { text: 'Needs your attention' }), inboxList(doc, c, { canEdit: false, ctx, limit: 5 }),
        el(doc, 'h3', { text: 'Recent activity' }), timelineList(doc, data, ids, { filter: 'all', more: false }, ctx, 4),
        el(doc, 'p', { class: 'fa-note' }, el(doc, 'a', { href: '#agents', class: 'link-btn', text: 'Open Agents', attrs: { 'data-goto': 'agents' } })))));
    return;
  }

  paint(st, 'summary', frame, `${base}${JSON.stringify([c.inbox.length, c.needs, c.stalled, c.failed, c.down, c.running])}`, () => card(doc, 'Agents', null, kpis(doc, c)), { section: 'now' });
  paint(st, 'inbox', frame, `${base}${JSON.stringify([c.inbox, c.machines.map((m) => [m.id, !!m.counts])])}`, () => card(doc, 'Inbox', 'Approvals, questions, stalled and failed runs', inboxList(doc, c, { canEdit, ctx, limit: 50 })), { section: 'now' });
  paint(st, 'machines', frame, `${base}${JSON.stringify(c.machines)}`, () => card(doc, 'Machines and signals', 'Unavailable means the machine does not report it, not that it is fine', machineTable(doc, c, ctx)), { section: 'signals' });
  paint(st, 'timeline', frame, `${base}${st.filter}${st.more}${JSON.stringify(timelineEvents(data, ids, 'all'))}`, () => card(doc, 'Activity timeline', 'Newest first', timelineList(doc, data, ids, st, ctx, 40)), { section: 'activity' });
  paint(st, 'alerts', frame, `${base}${JSON.stringify(inScope(data.alerts, ids).slice(0, 15))}`, () => card(doc, 'Notifications', 'What was pushed, held or left to the host', alertsLog(doc, data, ids, ctx)), { section: 'notify' });
  paint(st, 'settings', frame, `${JSON.stringify([data.settings, st.canEdit, st.editError, st.preview, [...ids].sort()])}`, () => card(doc, 'Quiet hours, snooze and summaries', null, settingsForm(doc, data, ids, st, ctx)), { skipWhileFocused: true, section: 'notify' });
}
