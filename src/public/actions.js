// Opt-in machine actions UI. Does nothing unless the server reports actions enabled.
const $ = (id) => document.getElementById(id);
let state = null;

async function loadState() {
  try {
    const res = await fetch('/api/actions', { cache: 'no-store' });
    state = await res.json();
  } catch {
    state = null;
  }
  return state?.enabled ? state : null;
}

async function act(type, body) {
  const res = await fetch(`/api/actions/${type}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-APM-Action-Token': state.token },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) throw new Error(data.error || `Action failed (${res.status})`);
  return data;
}

function say(msg, bad = false) {
  const el = $('actions-status');
  el.className = `banner${bad ? ' bad' : ''}`;
  el.textContent = msg;
}

async function run(label, fn) {
  try {
    say(`${label}…`);
    say(await fn());
  } catch (err) {
    say(err.message, true);
  }
}

async function runnerOptions() {
  try {
    const r = await (await fetch('/api/runners')).json();
    $('actions-runner').innerHTML = (r.runners || []).map((x) => x.service?.unit).filter(Boolean).map((u) => `<option>${u.replace(/[<>&"]/g, '')}</option>`).join('');
  } catch {}
}

function buildPanel() {
  const card = document.createElement('article');
  card.className = 'card';
  card.innerHTML = `<div class="card-head"><h2>Actions</h2><span class="muted">enabled · audit logged</span></div>
    <div id="actions-status" class="banner hidden"></div>
    <div class="btns wrap">
      <select id="actions-runner"></select>
      <button class="btn ghost" id="act-runner">Restart runner</button>
      <button class="btn ghost" id="act-cleanup-dry">Cleanup preview</button>
      <button class="btn ghost" id="act-cleanup">Run cleanup</button>
      <button class="btn ghost" id="act-prune">Prune Docker build cache</button>
    </div>`;
  (document.getElementById('storage-side') || document.querySelector('main')).appendChild(card);
  $('act-cleanup-dry').onclick = () => run('Previewing', async () => {
    const d = await act('run-cleanup', { dry: true });
    return `Would free ${d.result.freedMB} MB from ${d.result.actionCount} items.`;
  });
  $('act-cleanup').onclick = () => {
    if (!confirm('Run storage cleanup now? (needs a recent preview)')) return;
    run('Cleaning', async () => `Freed ${(await act('run-cleanup', {})).result.freedMB} MB.`);
  };
  $('act-prune').onclick = () => {
    if (!confirm('Prune Docker builder cache?')) return;
    run('Pruning', async () => (await act('prune-docker-cache', {})).output || 'Pruned.');
  };
  $('act-runner').onclick = () => {
    const unit = $('actions-runner').value;
    if (!unit || !confirm(`Restart ${unit}? A running job will be interrupted.`)) return;
    run('Restarting', async () => (await act('restart-runner', { unit })).outcome);
  };
  runnerOptions();
}

function decorateProcs() {
  const box = $('procs');
  const obs = new MutationObserver(() => {
    obs.disconnect();
    for (const row of box.querySelectorAll('.proc:not([data-act])')) {
      row.dataset.act = '1';
      const pn = row.querySelector('.pn');
      const pid = Number(pn?.querySelector('span')?.textContent);
      const comm = pn?.firstChild?.textContent;
      if (!pid || !comm) continue;
      const b = document.createElement('button');
      b.className = 'btn ghost';
      b.textContent = 'Stop';
      b.onclick = () => {
        if (!confirm(`Stop ${comm} (PID ${pid})? Sends SIGTERM, then SIGKILL if it ignores it.`)) return;
        run('Stopping', async () => `${comm}: ${(await act('kill-process', { pid, comm })).outcome}`);
      };
      pn.appendChild(b);
    }
    obs.observe(box, { childList: true });
  });
  obs.observe(box, { childList: true });
}

if (await loadState()) {
  buildPanel();
  decorateProcs();
}
