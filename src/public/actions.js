// Opt-in machine actions + styled confirmation modal + ephemeral toasts.
// Zero MutationObservers — integrated directly into row actions and view toolbars.

let state = null;
const readyListeners = new Set();

export function toast(msg, bad = false) {
  const stack = document.getElementById('toast-stack');
  if (!stack) return;
  const el = document.createElement('div');
  el.className = `toast${bad ? ' bad' : ''}`;
  el.textContent = msg;
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 200ms ease';
    setTimeout(() => el.remove(), 220);
  }, bad ? 4500 : 2600);
}

export function confirmDialog({ title, body, okLabel = 'Confirm', danger = true }) {
  return new Promise((resolve) => {
    const dlg = document.getElementById('confirm-dialog');
    if (!dlg) return resolve(false);
    document.getElementById('confirm-title').textContent = title;
    document.getElementById('confirm-body').textContent = body;
    const okBtn = document.getElementById('confirm-ok');
    const cancelBtn = document.getElementById('confirm-cancel');
    okBtn.textContent = okLabel;
    okBtn.className = `btn ${danger ? 'danger' : 'primary'}`;

    const finish = (val) => {
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      dlg.removeEventListener('cancel', onCancel);
      dlg.removeEventListener('click', onBackdrop);
      if (dlg.open) dlg.close();
      resolve(val);
    };
    const onOk = () => finish(true);
    const onCancel = () => finish(false);
    const onBackdrop = (e) => { if (e.target === dlg) finish(false); };

    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    dlg.addEventListener('cancel', onCancel);
    dlg.addEventListener('click', onBackdrop);
    dlg.showModal();
  });
}

export function actionsEnabled() {
  return Boolean(state?.enabled);
}

export function onActionsReady(fn) {
  readyListeners.add(fn);
  if (state?.enabled) fn(state);
}

export async function invokeAction(type, body = {}) {
  if (!state?.enabled) throw new Error('Actions are disabled');
  const res = await fetch(`/api/actions/${type}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-APM-Action-Token': state.token },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) throw new Error(data.error || `Action failed (${res.status})`);
  return data;
}

export async function stopProcess(pid, comm) {
  const ok = await confirmDialog({
    title: `Stop ${comm}?`,
    body: `PID ${pid}. Sends SIGTERM, then SIGKILL if unresponsive.`,
    okLabel: 'Stop process',
    danger: true,
  });
  if (!ok) return false;
  try {
    const res = await invokeAction('kill-process', { pid, comm });
    toast(`${comm}: ${res.outcome}`);
    return true;
  } catch (err) {
    toast(err.message, true);
    return false;
  }
}

export async function restartRunner(unit, name) {
  const ok = await confirmDialog({
    title: `Restart ${name || unit}?`,
    body: 'Any running job on this runner will be interrupted.',
    okLabel: 'Restart',
    danger: true,
  });
  if (!ok) return false;
  try {
    const res = await invokeAction('restart-runner', { unit });
    toast(`${name || unit}: ${res.outcome}`);
    return true;
  } catch (err) {
    toast(err.message, true);
    return false;
  }
}

export async function pruneDockerCache() {
  const ok = await confirmDialog({
    title: 'Prune Docker build cache?',
    body: 'Removes unused Docker builder cache layers.',
    okLabel: 'Prune cache',
    danger: true,
  });
  if (!ok) return false;
  try {
    const res = await invokeAction('prune-docker-cache', {});
    toast(res.output || 'Docker build cache pruned');
    return true;
  } catch (err) {
    toast(err.message, true);
    return false;
  }
}

async function init() {
  try {
    const res = await fetch('/api/actions', { cache: 'no-store' });
    const data = await res.json();
    state = data?.enabled ? data : null;
  } catch {
    state = null;
  }
  const pruneBtn = document.getElementById('btn-docker-prune');
  if (pruneBtn) {
    pruneBtn.classList.toggle('hidden', !actionsEnabled());
    if (actionsEnabled()) {
      pruneBtn.addEventListener('click', async () => {
        pruneBtn.disabled = true;
        try { await pruneDockerCache(); } finally { pruneBtn.disabled = false; }
      });
    }
  }
  if (state?.enabled) {
    for (const fn of readyListeners) {
      try { fn(state); } catch {}
    }
  }
}

init();
