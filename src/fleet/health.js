import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const env = process.env;
const home = os.homedir();
const t3Home = env.T3CODE_HOME?.replace(/^~(?=[/\\])/, home) || path.join(home, '.t3');

async function run(file, args, cwd) {
  try {
    return (await exec(file, args, {
      cwd, timeout: 1500, killSignal: 'SIGKILL', maxBuffer: 256 * 1024, windowsHide: true,
      env: { ...env, LC_ALL: 'C', GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0',
        GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' },
    })).stdout;
  } catch (error) {
    // lsof reports no matches with exit 1.
    if (file === 'lsof' && error.code === 1 && !error.stderr) return '';
    return null;
  }
}

function git(run, cwd, ...args) {
  return run('git', ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', ...args], cwd);
}

export function parseListeners(output, platform) {
  const listeners = [];
  let pid;
  let name;
  for (const line of output.split(/\r?\n/)) {
    let endpoint;
    if (platform === 'darwin') {
      if (/^p\d+$/.test(line)) { pid = Number(line.slice(1)); name = null; }
      if (line.startsWith('c')) name = line.slice(1);
      if (line.startsWith('n')) endpoint = line.slice(1);
    } else if (platform === 'linux') {
      endpoint = line.trim().split(/\s+/)[3];
      const process = line.match(/\("([^"]+)",pid=(\d+)/);
      name = process?.[1] ?? null;
      pid = process ? Number(process[2]) : null;
    } else if (platform === 'win32') {
      const [protocol, address, , state, owner] = line.trim().split(/\s+/);
      if (protocol !== 'TCP' || state !== 'LISTENING') continue;
      endpoint = address;
      pid = Number(owner) || null;
    }
    const match = endpoint?.match(/^(.+):(\d+)$/);
    if (!match) continue;
    const host = match[1].replace(/^\[|\]$/g, '');
    const port = Number(match[2]);
    if ((host !== '*' && !net.isIP(host)) || port < 1 || port > 65535) continue;
    listeners.push({ host, port, pid, name: name ?? null });
  }
  return listeners;
}

function httpResponds(host, port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const finish = (result) => { socket.destroy(); resolve(result); };
    socket.setTimeout(350, () => finish(false));
    socket.once('error', () => finish(false));
    socket.once('end', () => finish(false));
    // A fixed request to a locally enumerated socket. No credentials, redirects or response body.
    socket.once('connect', () => socket.write('HEAD / HTTP/1.0\r\nHost: localhost\r\n\r\n'));
    socket.once('data', (data) => finish(/^HTTP\/1\.[01] [1-5]\d\d\b/.test(data.toString('ascii', 0, 16))));
  });
}

const listenerCommands = {
  darwin: ['lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpcn']],
  linux: ['ss', ['-H', '-ltnp']],
  win32: ['netstat', ['-ano', '-p', 'tcp']],
};
const devProcess = /^(node(js)?|bun|deno|python[\d.]*|ruby|php|vite|next-server.*|webpack.*|uvicorn|gunicorn|dotnet)(\.exe)?$/i;

async function collectMachine({ run, platform, interfaces, probe, linkHost }) {
  const processOutput = platform === 'win32'
    ? await run('tasklist', ['/FO', 'CSV', '/NH'])
    : await run('ps', ['-A', '-o', 'pid=', '-o', 'comm=']);
  const processes = new Map();
  for (const line of (processOutput ?? '').split(/\r?\n/)) {
    const match = platform === 'win32' ? line.match(/^"([^"]+)","(\d+)"/) : line.match(/^\s*(\d+)\s+(.+)$/);
    if (!match) continue;
    const [, pid, name] = platform === 'win32' ? [null, match[2], match[1]] : match;
    processes.set(Number(pid), name.split(/[/\\]/).at(-1));
  }
  const raw = listenerCommands[platform] ? await run(...listenerCommands[platform]) : null;
  const addresses = new Set(Object.values(interfaces).flat().map(({ address }) => address));
  const candidates = new Map();
  for (const listener of parseListeners(raw ?? '', platform)) {
    const name = listener.name || processes.get(listener.pid);
    if (!devProcess.test(name ?? '')) continue;
    const { host, port } = listener;
    const wildcard = host === '*' || host === '0.0.0.0' || host === '::';
    const loopback = /^127\./.test(host) || host === '::1';
    if (!wildcard && !loopback && !addresses.has(host)) continue;
    const external = net.isIP(linkHost) && addresses.has(linkHost) &&
      !/^(127\.|::1$|::ffff:127\.)/i.test(linkHost) && !loopback &&
      (host === linkHost || (wildcard && (host === '*' || net.isIP(host) === net.isIP(linkHost))));
    const target = external ? linkHost : wildcard ? (host === '::' ? '::1' : '127.0.0.1') : host;
    candidates.set(`${target}:${port}`, { port, name, target, linkHost: external ? linkHost : null });
  }
  const servers = await Promise.all([...candidates.values()].slice(0, 24).map(async ({ target, ...server }) =>
    ({ ...server, reachable: await probe(target, server.port) })));
  const names = [...processes.values()];
  const dockerHost = platform === 'win32' ? 'npipe:////./pipe/docker_engine'
    : `unix://${platform === 'darwin' ? path.join(home, '.docker/run/docker.sock') : '/var/run/docker.sock'}`;
  const dockerArgs = ['--host', dockerHost];
  const [docker, dockerDisk] = await Promise.all([
    run('docker', [...dockerArgs, 'ps', '--quiet']),
    run('docker', [...dockerArgs, 'system', 'df', '--format', '{{.Type}}: {{.Size}} ({{.Reclaimable}} reclaimable)']),
  ]);
  const t3Unit = env.T3_SERVICE_NAME || 't3code.service';
  const systemd = platform === 'linux' && /^[\w.@-]+\.service$/.test(t3Unit)
    ? await run('systemctl', ['--user', 'show', '--property=ActiveState', '--value', '--', t3Unit]) : null;
  return {
    servers: raw == null ? null : servers,
    serversLimited: candidates.size > 24,
    processVisibility: processOutput != null,
    dockerStorage: dockerDisk == null ? null : dockerDisk.trim().split(/\r?\n/).filter(Boolean),
    services: {
      dockerContainers: docker == null ? null : docker.split(/\s+/).filter(Boolean).length,
      t3Service: systemd?.trim() || null,
      t3: processOutput == null ? null : names.filter((name) => /^(t3(code)?([ -]server)?|t3 code)(\.exe)?$/i.test(name)).length,
      runners: processOutput == null ? null : names.filter((name) => /^Runner\.Listener(\.exe)?$/i.test(name)).length,
    },
  };
}

export function parseWorktrees(output) {
  return output.split('\0\0').flatMap((record) => {
    const fields = record.split('\0');
    const dir = fields.find((field) => field.startsWith('worktree '))?.slice(9);
    const branch = fields.find((field) => field.startsWith('branch refs/heads/'))?.slice(18);
    return dir && !fields.includes('bare') ? [{ dir, branch: branch ?? null, locked: fields.some((field) => /^locked(?: |$)/.test(field)) }] : [];
  });
}

async function directories(dir, limit) {
  const entries = [];
  try {
    let visited = 0;
    for await (const entry of await fs.opendir(dir)) {
      if (++visited > 256) break;
      if (entry.isDirectory()) entries.push(path.join(dir, entry.name));
      if (entries.length >= limit) break;
    }
  } catch {}
  return entries;
}

async function measure(dir, limit, deadline) {
  let bytes = 0;
  let entries = 0;
  let complete = true;
  async function walk(current, depth) {
    if (depth > 32) { complete = false; return; }
    for await (const entry of await fs.opendir(current)) {
      if (++entries > limit || Date.now() > deadline) { complete = false; return; }
      const file = path.join(current, entry.name);
      try {
        if (entry.isDirectory()) await walk(file, depth + 1);
        else if (entry.isFile()) bytes += (await fs.lstat(file)).size;
      } catch { complete = false; }
    }
  }
  try {
    if (Date.now() > deadline || !(await fs.lstat(dir)).isDirectory()) return null;
    await walk(dir, 0);
    return { bytes, complete };
  } catch { return null; }
}

export function githubRepo(remote) {
  return remote?.trim().match(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/)?.[1] ?? null;
}

async function inspectTree(run, tree, now, deadline, queryPR) {
  const { dir, branch, locked } = tree;
  const [status, ahead, date, defaultRef, remote] = await Promise.all([
    git(run, dir, 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=normal'),
    branch ? git(run, dir, 'rev-list', '--count', '@{upstream}..HEAD') : null,
    git(run, dir, 'log', '-1', '--format=%ct'),
    git(run, dir, 'symbolic-ref', 'refs/remotes/origin/HEAD'),
    queryPR && branch ? git(run, dir, 'config', '--local', '--get', 'remote.origin.url') : null,
  ]);
  const defaultBranch = defaultRef?.trim().match(/^refs\/remotes\/origin\/(.+)$/)?.[1];
  const merged = defaultBranch && branch && branch !== defaultBranch
    ? await git(run, dir, 'rev-list', '--count', `${defaultRef.trim()}..HEAD`) : null;
  const repo = githubRepo(remote);
  const pr = repo && branch && Date.now() < deadline
    ? await run('gh', ['pr', 'list', '--repo', `github.com/${repo}`, '--head', branch,
      '--state', 'all', '--limit', '1', '--json', 'number,state,isDraft,headRepositoryOwner,isCrossRepository']) : null;
  let pullRequest = null;
  if (pr != null) {
    try {
      const result = JSON.parse(pr)[0];
      pullRequest = result ? {
        number: result.number, state: result.state, draft: result.isDraft,
        ambiguous: result.isCrossRepository || result.headRepositoryOwner?.login?.toLowerCase() !== repo.split('/')[0].toLowerCase(),
      } : { state: 'NONE' };
    } catch {}
  }
  const timestamp = date?.trim() && Number(date.trim()) * 1000;
  return { branch, locked, changed: status == null ? null : status.split('\0').filter(Boolean).length,
    unpushed: ahead == null ? null : Number(ahead.trim()),
    merged: merged == null ? null : Number(merged.trim()) === 0,
    stale: timestamp ? now - timestamp >= 14 * 86400_000 : null, pullRequest };
}

async function collectStorage({ run, roots, cachePaths, now, queryPR }) {
  const deadline = Date.now() + 9000;
  const trees = new Map();
  const rootsToScan = roots.slice(0, 8);
  let scanLimited = roots.length > rootsToScan.length;
  let rootsUnavailable = 0;
  for (const root of rootsToScan) {
    if (Date.now() > deadline || trees.size >= 12) { scanLimited = true; break; }
    const raw = await git(run, root, 'worktree', 'list', '--porcelain', '-z');
    if (raw == null) rootsUnavailable++;
    const parsed = parseWorktrees(raw ?? '');
    parsed.forEach((tree, index) => {
      if (trees.size < 12 || trees.has(tree.dir)) trees.set(tree.dir, { ...tree, group: parsed[0].dir, linked: index > 0 });
      else scanLimited = true;
    });
  }
  const repos = [];
  const dependencyTrees = new Set();
  for (const tree of trees.values()) {
    if (Date.now() > deadline) { scanLimited = true; break; }
    const health = await inspectTree(run, tree, now, deadline, queryPR);
    const [size, dependencies] = await Promise.all([
      tree.linked ? measure(tree.dir, 3000, deadline) : null,
      measure(path.join(tree.dir, 'node_modules'), 3000, deadline),
    ]);
    if (dependencies != null) dependencyTrees.add(tree.dir);
    repos.push({ name: path.basename(tree.dir), repository: path.basename(tree.group), linked: tree.linked,
      duplicateDependencies: dependencies != null && tree.linked && dependencyTrees.has(tree.group),
      ...health, size, dependencies });
  }
  const caches = [];
  for (const [name, dir] of Object.entries(cachePaths)) {
    caches.push({ name, size: await measure(dir, 3000, deadline) });
  }
  return { repos, scanLimited, rootsUnavailable, caches };
}

export async function scanHealth({
  run: command = run, platform = process.platform, interfaces = os.networkInterfaces(), probe = httpResponds,
  linkHost = env.APM_HEALTH_LINK_IP, queryPR = env.APM_HEALTH_GITHUB === '1', now = Date.now(),
  roots, cachePaths = {
    npm: path.join(home, '.npm', '_cacache'), pip: path.join(home, { darwin: 'Library/Caches/pip', win32: 'AppData/Local/pip/Cache' }[platform] ?? '.cache/pip'),
    ...(platform === 'darwin' ? {
      'Xcode DerivedData': path.join(home, 'Library/Developer/Xcode/DerivedData'),
      'Xcode Archives': path.join(home, 'Library/Developer/Xcode/Archives'),
      'iOS Simulators': path.join(home, 'Library/Developer/CoreSimulator/Devices'),
    } : {}),
  },
} = {}) {
  if (!roots) {
    const configured = (env.APM_HEALTH_REPOS ?? '').split(path.delimiter).filter(path.isAbsolute);
    const projects = await directories(path.join(t3Home, 'worktrees'), 4);
    const discovered = await Promise.all(projects.map((dir) => directories(dir, 1)));
    roots = [...configured, process.cwd(), ...discovered.flat()];
  }
  const [machine, storage] = await Promise.all([
    collectMachine({ run: command, platform, interfaces, probe, linkHost }),
    collectStorage({ run: command, roots, cachePaths, now, queryPR }),
  ]);
  return { collectedAt: now, ...machine, ...storage };
}

let cached = null;
let scanning = null;
let attemptedAt = -Infinity;

export async function collect({ now = Date.now() } = {}) {
  if (!scanning && now - attemptedAt >= 120_000) {
    attemptedAt = now;
    scanning = scanHealth({ now }).then((result) => { cached = result; }).catch(() => {}).finally(() => { scanning = null; });
  }
  return cached;
}
