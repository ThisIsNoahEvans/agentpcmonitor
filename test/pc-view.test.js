import assert from 'node:assert/strict';
import test from 'node:test';

test('PC selection survives updates, escapes data and distinguishes missing readings from zero', async t => {
  const elements = new Map();
  function element() {
    return {
      children: [],
      get childElementCount() { return this.children.length; },
      set innerHTML(html) { this.html = html; this.children = html.startsWith('<div class="pc-columns"') ? [{}] : []; },
      get innerHTML() { return this.html; },
      append(child) { this.children.push(child); },
      addEventListener(event, handler) { this[event] = handler; },
      setAttribute(name, value) { this[name] = value; },
    };
  }
  globalThis.document = {
    createElement: element,
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, element());
      return elements.get(id);
    },
  };
  t.after(() => { delete globalThis.document; });
  const { renderPCs } = await import('../src/public/pcs.js');
  const local = { id: 'local', status: 'online', hostname: 'hub', memory: { used: 1, total: 2 }, threads: [] };
  const pc = { ...local, id: 'peer-0', hostname: '<test>', threads: null };
  renderPCs([local, pc]);
  const summary = elements.get('pc-summary');
  const detail = elements.get('pc-detail');
  const remote = elements.get('pc-list').children[2];
  assert.match(summary.innerHTML, /0<\/b> Running/);
  assert.match(summary.innerHTML, /1 of 2 PCs/);
  remote.click();
  assert.match(detail.innerHTML, /&lt;test&gt;/);
  assert.doesNotMatch(detail.innerHTML, /Open overview/);
  pc.threads = [{ title: '<unsafe>', state: 'waiting' }];
  renderPCs([local, pc]);
  assert.match(detail.innerHTML, /&lt;unsafe&gt;/);
  assert.match(summary.innerHTML, /1<\/b> Waiting/);
  local.threads = null;
  pc.status = 'offline';
  renderPCs([local, pc]);
  assert.match(summary.innerHTML, /—<\/b> Running/);
  assert.doesNotMatch(detail.innerHTML, /unsafe/);
  assert.equal(remote['aria-pressed'], 'true');
});
