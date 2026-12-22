import { fmtBytes } from './fmt.js';

function add(parent, tag, text, className) {
  const node = parent.ownerDocument.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  parent.append(node);
  return node;
}

export function serverURL({ reachable, linkHost, port }) {
  if (!reachable || !Number.isInteger(port) || port < 1 || port > 65535 || typeof linkHost !== 'string') return null;
  const ipv4 = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(linkHost);
  const ipv6 = linkHost.includes(':') && /^[a-f\d:.]+$/i.test(linkHost);
  if (!ipv4 && !ipv6) return null;
  if (ipv4 && linkHost.split('.').some((part) => String(Number(part)) !== part || Number(part) > 255)) return null;
  try {
    const url = new URL(`http://${ipv6 ? `[${linkHost}]` : linkHost}:${port}/`);
    return url.href;
  } catch { return null; }
}

const amount = (value) => value == null ? 'Unavailable' : String(value);
const size = (value) => value == null ? 'Unavailable' : `${value.complete ? '' : 'at least '}${fmtBytes(value.bytes)}`;

function list(root, title, items, empty, paint) {
  const group = add(root, 'div', null, 'hl-group');
  add(group, 'h3', title);
  if (!items?.length) {
    add(group, 'p', items ? empty : 'Unavailable', 'fv-missing');
    return;
  }
  const ul = add(group, 'ul', null, 'hl-list');
  for (const item of items) paint(add(ul, 'li'), item);
}

function machine(root, health, online) {
  list(root, 'Development servers', health.servers, 'No development listeners identified.', (li, server) => {
    const label = `${server.name} on port ${server.port}`;
    const url = online ? serverURL(server) : null;
    if (url) {
      const link = add(li, 'a', label);
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
    } else add(li, 'span', label);
    add(li, 'small', server.reachable ? 'Responding' : 'No HTTP response');
  });
  if (health.serversLimited) add(root, 'p', 'Showing up to 24 development listeners.');
  if (!health.processVisibility) add(root, 'p', 'Process list unavailable. Listener identification may be incomplete.');
  const { dockerContainers, t3, t3Service, runners } = health.services;
  list(root, 'Services', [
    ['Docker containers running', amount(dockerContainers)],
    ...(t3Service ? [['T3 Code service', t3Service]] : []),
    ['T3 Code processes', amount(t3)],
    ['GitHub runner listeners', amount(runners)],
  ], '', (li, [label, value]) => { add(li, 'span', label); add(li, 'b', value); });
}

/** What a repository still needs, as [text, tone]. An empty tone is information, not a task. */
function repoFlags(repo) {
  const out = [];
  if (repo.changed == null) out.push(['Changes unknown', '']);
  else if (repo.changed) out.push([`${repo.changed} uncommitted`, 'warn']);
  if (repo.unpushed) out.push([`${repo.unpushed} unpushed`, 'warn']);
  const pr = repo.pullRequest;
  if (pr) out.push([pr.ambiguous ? 'PR unclear' : `PR ${String(pr.state).toLowerCase()}${pr.draft ? ', draft' : ''}`, '']);
  if (repo.linked && repo.stale) out.push([repo.merged ? 'Merged, unused' : 'Unused', 'warn']);
  else if (repo.linked && repo.merged) out.push(['Merged', '']);
  if (repo.locked) out.push(['Locked', '']);
  return out;
}

function storage(root, health) {
  const paint = (li, repo) => {
    const main = add(li, 'span');
    add(main, 'strong', repo.linked ? `${repo.repository} / ${repo.name}` : repo.name);
    add(main, 'small', [
      repo.branch ?? 'Detached, or branch unavailable',
      repo.dependencies ? `node_modules ${size(repo.dependencies)}${repo.duplicateDependencies ? ', also in the main checkout' : ''}` : null,
      repo.linked && repo.size ? `checkout ${size(repo.size)}` : null,
    ].filter(Boolean).join(' · '));
    const flags = add(li, 'span', null, 'hl-flags');
    for (const [text, tone] of repoFlags(repo)) add(flags, 'span', text, `tag ${tone}`);
  };
  const repos = health.repos;
  const open = repos?.filter((r) => repoFlags(r).some(([, tone]) => tone));
  list(root, 'Repositories with something outstanding', open, repos?.length ? 'Every repository is clean and pushed.' : 'No repositories discovered.', paint);
  if (repos && open.length && open.length < repos.length) {
    const rest = add(root, 'details');
    add(rest, 'summary', `${repos.length - open.length} more with nothing outstanding`);
    const ul = add(rest, 'ul', null, 'hl-list');
    for (const repo of repos) if (!open.includes(repo)) paint(add(ul, 'li'), repo);
  }
  if (health.scanLimited) add(root, 'p', 'Repository scan reached its time or entry limit.');
  if (health.rootsUnavailable) add(root, 'p', `Repository discovery unavailable for ${health.rootsUnavailable} scan roots.`);
  list(root, 'Caches', health.caches, 'No cache locations configured.', (li, cache) => {
    add(li, 'span', cache.name);
    add(li, 'b', size(cache.size));
  });
  list(root, 'Docker storage', health.dockerStorage, 'No Docker usage reported.', (li, item) => { add(li, 'span', item); });
}

const rendered = new WeakMap();

export function render(root, { pcs, view }) {
  const signature = JSON.stringify([view, pcs.map((pc) => [pc.id, pc.name, pc.label, pc.status, pc.extensions?.health])]);
  if (rendered.get(root) === signature) return;
  rendered.set(root, signature);
  root.replaceChildren();
  if (view !== 'machine' && view !== 'storage') return;
  if (!pcs.length) add(root, 'p', 'No machines in this view.');
  for (const pc of pcs) {
    const section = add(root, 'section', null, 'card');
    const health = pc.extensions?.health;
    const online = pc.status === 'online';
    const head = add(section, 'div', null, 'card-head');
    add(head, 'h2', `${String(pc.name ?? pc.hostname ?? pc.label ?? pc.id).replace(/(.)\.local$/i, '$1')} · ${pc.status ?? 'status unavailable'}`);
    if (!health) {
      add(section, 'p', !online && pc.status !== 'stale' ? 'Health data unavailable.'
        : pc.id === 'local' ? 'The first check is still running. Results appear here within a minute.'
        : 'Not reported. Service and repository checks need the companion on this PC; SSH readings do not include them.', 'note');
      continue;
    }
    if (Number.isFinite(health.collectedAt)) add(head, 'span', `Checked ${new Date(health.collectedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`, 'meta');
    if (view === 'machine') machine(section, health, online);
    else storage(section, health);
  }
}
