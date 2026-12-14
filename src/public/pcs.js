import { esc, fmtBytes, fmtUptime, setText } from './fmt.js';

const list = document.getElementById('pc-list');
const detail = document.getElementById('pc-detail');
let selected = 'local';
let current = [];

function percent(value) {
  return Number.isFinite(value) ? Math.min(100, Math.max(0, Math.round(value))) : null;
}

function meter(label, value) {
  const n = percent(value);
  const tone = n >= 95 ? 'critical' : n >= 85 ? 'high' : '';
  return `<span class="pc-meter ${tone}"><small>${label}</small>
    <b>${n === null ? '—' : n + '%'}</b>
    <span><i style="width:${n ?? 0}%"></i></span></span>`;
}

function counts(threads) {
  if (!threads) return 'Unavailable';
  const waiting = threads.filter(t => t.state === 'waiting').length;
  return `${threads.length - waiting} running${waiting ? `<em>${waiting} waiting</em>` : ''}`;
}

function row(pc) {
  const live = pc.status === 'online';
  return `<span class="pc-name"><strong>${esc(pc.hostname)}</strong>
      <small>${esc(pc.platform || 'SSH')}${pc.id === 'local' ? ' · Local' : ''}</small></span>
    <span class="pc-status ${pc.status}">${pc.status}</span>
    ${meter('CPU', live ? pc.cpu : null)}
    ${meter('Memory', live ? 100 * pc.memory.used / pc.memory.total : null)}
    ${meter('Disk', live && pc.disk ? 100 * pc.disk.used / pc.disk.total : null)}
    <span class="pc-runs">${live ? counts(pc.threads) : '—'}</span>`;
}

function capacity(label, metric) {
  return `<div><dt>${esc(label)}</dt><dd>${metric ? fmtBytes(metric.used) + ' / ' + fmtBytes(metric.total) : '—'}</dd></div>`;
}

function inspect(pc) {
  const live = pc.status === 'online';
  const heading = `<div class="pc-title"><h2>${esc(pc.hostname)}</h2>
    ${pc.id === 'local' ? '<button class="btn" data-goto="overview">Open overview</button>' : ''}
    </div>`;
  if (!live && !pc.seen) return heading + `<p>${pc.status === 'connecting' ? 'Connecting over SSH…' : 'No response over SSH. Retrying automatically.'}</p>`;
  const threads = pc.threads?.map(t => `<li><span><strong>${esc(t.title || 'Untitled thread')}</strong>
    <small>${esc(t.project)}</small></span><span class="pc-status ${t.state === 'waiting' ? 'waiting' : 'online'}">${t.state === 'waiting' ? 'Waiting' : 'Running'}</span></li>`).join('');
  const stamp = pc.seen ? new Date(pc.seen).toLocaleString() : '';
  return heading + `<div class="pc-split">
    <section><h3>T3 threads</h3>
      ${!live ? '<p>Current activity unavailable. Retrying automatically.</p>' :
        threads ? `<ul>${threads}</ul>` : `<p>${pc.threads ? 'No active threads' : 'T3 data unavailable'}</p>`}
    </section>
    <section><h3>${live ? 'System' : 'Last known system'}</h3>
      <dl><div><dt>Processor</dt><dd>${esc(pc.model)}</dd></div>
      <div><dt>Logical cores</dt><dd>${esc(pc.cores)}</dd></div>
      ${capacity('Memory', pc.memory)}${capacity('Disk ' + (pc.disk?.root || ''), pc.disk)}
      <div><dt>Uptime</dt><dd>${fmtUptime(pc.uptime)}</dd></div>
      ${stamp ? `<div><dt>Last seen</dt><dd>${esc(stamp)}</dd></div>` : ''}</dl>
    </section></div>`;
}

export function renderPCs(pcs) {
  if (!pcs?.length) return;
  current = pcs;
  const online = pcs.filter(p => p.status === 'online');
  const reporting = online.filter(p => p.threads);
  const threads = reporting.flatMap(p => p.threads);
  const available = reporting.length > 0;
  const coverage = reporting.length < pcs.length
    ? `<small class="coverage">T3 data from ${reporting.length} of ${pcs.length} PCs</small>` : '';
  const waiting = threads.filter(t => t.state === 'waiting').length;
  setText(document.getElementById('pc-count'), `${online.length}/${pcs.length}`);
  document.getElementById('pc-summary').innerHTML = `
    <span><b>${online.length}<small> / ${pcs.length}</small></b> PCs online</span>
    <span><b>${available ? threads.length - waiting : "—"}</b> Running</span>
    <span class="${waiting ? 'waiting' : ''}"><b>${available ? waiting : "—"}</b> Waiting for input</span>${coverage}`;

  if (list.childElementCount !== pcs.length + 1) {
    list.innerHTML = '<div class="pc-columns" aria-hidden="true"><span>Computer</span><span>Status</span><span>CPU</span><span>Memory</span><span>Disk</span><span>T3 threads</span></div>';
    for (const pc of pcs) {
      const button = document.createElement('button');
      button.className = 'pc-row';
      button.addEventListener('click', () => {
        selected = pc.id;
        renderPCs(current);
      });
      list.append(button);
    }
  }
  const pc = pcs.find(p => p.id === selected) || pcs[0];
  pcs.forEach((item, i) => {
    const button = list.children[i + 1];
    button.setAttribute('aria-pressed', String(item === pc));
    button.innerHTML = row(item);
  });
  const html = inspect(pc);
  if (detail.innerHTML !== html) detail.innerHTML = html;
}
