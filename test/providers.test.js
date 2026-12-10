import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { toAccount } from '../src/collectors/providers.js';

const HOME = os.homedir();

test('maps Claude instances to their config home', () => {
  assert.equal(toAccount('claudeAgent', { driver: 'claudeAgent', displayName: 'Claude 1' }).credPath, path.join(HOME, '.claude', '.credentials.json'));
  const c2 = toAccount('claude_2', { driver: 'claudeAgent', displayName: 'Claude 2', accentColor: '#ff00e5', config: { homePath: '~/.claude2' } });
  assert.equal(c2.homeDir, path.join(HOME, '.claude2'));
  assert.equal(c2.label, 'Claude 2');
  assert.equal(c2.color, '#ff00e5');
  assert.equal(c2.kind, 'claude');
});

test('maps Antigravity instances to sha256(instanceId) dirs', () => {
  const a = toAccount('antigravity_5_ex', { driver: 'antigravity', displayName: 'Antigravity 5 EX' });
  const hash = createHash('sha256').update('antigravity_5_ex').digest('hex');
  assert.equal(a.hash, hash);
  assert.ok(a.usageHome.endsWith(path.join('providers', 'antigravity', hash, 'usage-home')));
  assert.ok(a.acpDir.endsWith(path.join('providers', 'antigravity', hash, 'antigravity-acp')));
});

test('unknown drivers read usage from the T3 cache', () => {
  const a = toAccount('cursor', { driver: 'cursor', displayName: 'Grok Build', accentColor: 'red;x' });
  assert.equal(a.kind, 't3');
  assert.equal(a.provider, 'Cursor');
  assert.equal(a.color, null);
  assert.equal(a.homeDir, path.join(HOME, '.cursor'));
  const oc = toAccount('opencode', { driver: 'opencode', config: { homePath: '~/custom-opencode' } });
  assert.equal(oc.kind, 't3');
  assert.equal(oc.provider, 'OpenCode');
  assert.equal(oc.dataDir, path.join(HOME, 'custom-opencode'));
  assert.equal(toAccount('codex', { driver: 'codex' }).label, 'Codex');
  assert.equal(toAccount('my_thing', { driver: 'newdriver' }).provider, 'Newdriver');
});
