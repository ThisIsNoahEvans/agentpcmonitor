import assert from 'node:assert/strict';
import test from 'node:test';
import { parseListeners, parseWorktrees, githubRepo, scanHealth } from '../src/fleet/health.js';
import { render, serverURL } from '../src/public/fleet-health.js';

test('recognizes listeners on each platform and rejects non-IP targets', () => {
  assert.deepEqual(parseListeners('p123\ncnode\nn*:5173\n', 'darwin'),
    [{ host: '*', port: 5173, pid: 123, name: 'node' }]);
  assert.deepEqual(parseListeners('LISTEN 0 128 [::1]:3000 [::]:* users:(("node",pid=43,fd=1))', 'linux'),
    [{ host: '::1', port: 3000, pid: 43, name: 'node' }]);
  assert.deepEqual(parseListeners('TCP 0.0.0.0:8080 0.0.0.0:0 LISTENING 33', 'win32'),
    [{ host: '0.0.0.0', port: 8080, pid: 33, name: null }]);
  assert.deepEqual(parseListeners('LISTEN 0 1 malicious.example:80 *:*', 'linux'), []);
});

test('handles worktree path spaces, detached worktrees and GitHub origin validation', () => {
  const input = ['worktree /one two', 'branch refs/heads/work', '', 'worktree /three', 'detached', 'locked reason', '', ''].join('\0');
  assert.deepEqual(parseWorktrees(input), [
    { dir: '/one two', branch: 'work', locked: false },
    { dir: '/three', branch: null, locked: true },
  ]);
  assert.equal(githubRepo('git@github.com:org/project.git'), 'org/project');
  assert.equal(githubRepo('https://github.com.example/org/project'), null);
});

test('probes only local addresses and makes external links opt-in', async () => {
  const probes = [];
  const result = await scanHealth({
    platform: 'linux', roots: [], cachePaths: {}, linkHost: '192.0.2.1',
    interfaces: { eth0: [{ address: '192.0.2.1' }] },
    run: async (command) => command === 'ss' ? [
      'LISTEN 0 10 127.0.0.1:3000 *:* users:(("node",pid=2,fd=1))',
      'LISTEN 0 10 0.0.0.0:3001 *:* users:(("node",pid=2,fd=2))',
      'LISTEN 0 10 192.0.2.2:3002 *:* users:(("node",pid=2,fd=3))',
      'LISTEN 0 10 0.0.0.0:22 *:* users:(("sshd",pid=3,fd=3))',
    ].join('\n') : null,
    probe: async (host, port) => { probes.push([host, port]); return true; },
  });
  assert.deepEqual(probes, [['127.0.0.1', 3000], ['192.0.2.1', 3001]]);
  assert.equal(serverURL(result.servers[0]), null);
  assert.equal(serverURL(result.servers[1]), 'http://192.0.2.1:3001/');
  assert.equal(serverURL({ reachable: true, linkHost: '192.0.2.1@host.invalid', port: 3001 }), null);
  assert.equal(result.services.dockerContainers, null);
});

class Element {
  children = [];
  ownerDocument = { createElement: () => new Element() };
  style = {};
  append(child) { this.children.push(child); }
  replaceChildren() { this.children = []; }
  texts() { return [this.textContent, ...this.children.flatMap((child) => child.texts())].filter(Boolean); }
  links() { return [this.href, ...this.children.flatMap((child) => child.links())].filter(Boolean); }
}

test('renders combined and scoped machines in both views and suppresses offline links', () => {
  const root = new Element();
  const health = {
    servers: [{ reachable: true, name: 'node', linkHost: '192.0.2.1', port: 3001 }],
    services: { dockerContainers: 0 }, repos: [], caches: [],
  };
  const pcs = [
    { id: 'a', name: 'Local', status: 'online', extensions: { health } },
    { id: 'b', name: 'Companion', status: 'offline', extensions: { health } },
    { id: 'c', name: 'Pending', status: 'connecting' },
  ];
  for (const view of ['machine', 'storage']) {
    render(root, { pcs, view });
    assert.ok(root.texts().includes('Local · online'));
    assert.ok(root.texts().includes('Companion · offline'));
    assert.ok(root.texts().includes('Health data unavailable.'));
    assert.equal(root.links().length, view === 'machine' ? 1 : 0);
    render(root, { pcs: [pcs[1]], view });
    assert.ok(root.texts().includes('Companion · offline'));
    assert.ok(!root.texts().includes('Local · online'));
    assert.deepEqual(root.links(), []);
  }
});

test('uses local tracking refs and opts in to GitHub reads', async () => {
  const calls = [];
  const run = async (command, args, cwd) => {
    calls.push({ command, args, cwd });
    if (command === 'gh') return '[{"number":59,"state":"OPEN","isDraft":true,"headRepositoryOwner":{"login":"org"}}]';
    if (command !== 'git') return null;
    const [subcommand, ...params] = args.slice(4);
    switch (subcommand) {
      case 'worktree': return ['worktree /main', 'branch refs/heads/main', '', 'worktree /linked', 'branch refs/heads/topic', '', ''].join('\0');
      case 'status': return cwd === '/linked' ? ' M src/file\0?? README\0' : '';
      case 'rev-list': return params.includes('@{upstream}..HEAD') ? '2\n' : '0\n';
      case 'log': return '1\n';
      case 'symbolic-ref': return 'refs/remotes/origin/main\n';
      case 'config': return 'https://github.com/org/repo.git\n';
      default: throw new Error(subcommand);
    }
  };
  const options = { run, roots: ['/main'], now: 15 * 86400_000, platform: 'unknown', cachePaths: {} };
  const baseline = await scanHealth({ ...options, queryPR: false });
  assert.ok(calls.every(({ command }) => command !== 'gh'));
  assert.equal(baseline.repos[1].pullRequest, null);
  const { repos: [, linked] } = await scanHealth({ ...options, queryPR: true });
  assert.equal(linked.changed, 2);
  assert.equal(linked.unpushed, 2);
  assert.equal(linked.merged, true);
  assert.equal(linked.stale, true);
  assert.deepEqual(linked.pullRequest, { number: 59, state: 'OPEN', draft: true, ambiguous: false });
  assert.ok(calls.filter(({ command }) => command === 'git').every(({ args }) => !args.includes('fetch')));
});
