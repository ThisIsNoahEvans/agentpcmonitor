function add(parent, tag, text) {
  const node = parent.ownerDocument.createElement(tag);
  if (text != null) node.textContent = text;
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
const size = (value) => value == null ? 'Unavailable' :
  `${value.complete ? '' : 'at least '}${(value.bytes / 1024 ** 2).toLocaleString(undefined, { maximumFractionDigits: 1 })} MiB`;

function list(root, title, items, empty, paint) {
  add(root, 'h4', title);
  if (!items?.length) {
    add(root, 'p', items ? empty : 'Unavailable');
    return;
  }
  const ul = add(root, 'ul');
  for (const item of items) paint(add(ul, 'li'), item);
}

function machine(root, health, online) {
  list(root, 'Development servers', health.servers, 'No development listeners identified.', (li, server) => {
    const label = `${server.name} · port ${server.port}`;
    const url = online ? serverURL(server) : null;
    if (url) {
      const link = add(li, 'a', label);
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
    } else add(li, 'span', label);
    add(li, 'span', server.reachable ? ' · HTTP responded on machine' : ' · HTTP response unavailable');
  });
  if (health.serversLimited) add(root, 'p', 'Showing up to 24 development listeners.');
  if (!health.processVisibility) add(root, 'p', 'Process list unavailable. Listener identification may be incomplete.');
  const { dockerContainers, t3, t3Service, runners } = health.services;
  list(root, 'Services', [
    `Docker running containers · ${amount(dockerContainers)}`,
    ...(t3Service ? [`T3 user service · ${t3Service}`] : []),
    `T3 processes · ${amount(t3)}`,
    `GitHub Actions runner listeners · ${amount(runners)}`,
  ], '', (li, value) => { li.textContent = value; });
}

function storage(root, health) {
  list(root, 'Repositories and worktrees', health.repos, 'No repositories discovered.', (li, repo) => {
    add(li, 'strong', repo.linked ? `${repo.repository} / ${repo.name}` : repo.name);
    const details = [
      repo.branch ?? 'Detached or unavailable',
      `Changes: ${amount(repo.changed)}`,
      `Ahead of upstream: ${amount(repo.unpushed)}`,
      `PR: ${repo.pullRequest?.ambiguous ? 'Ambiguous head' : amount(repo.pullRequest?.state)}${repo.pullRequest?.draft ? ' (draft)' : ''}`,
      `node_modules: ${size(repo.dependencies)}${repo.duplicateDependencies ? ' (also installed in main checkout)' : ''}`,
    ];
    if (repo.linked) details.push(
      `Stale: ${amount(repo.stale)}`, `Merged by ancestry: ${amount(repo.merged)}`,
      `Checkout size: ${size(repo.size)}`, ...(repo.locked ? ['Locked'] : []),
    );
    add(li, 'div', details.join(' · '));
  });
  if (health.scanLimited) add(root, 'p', 'Repository scan reached its time or entry limit.');
  if (health.rootsUnavailable) add(root, 'p', `Repository discovery unavailable for ${health.rootsUnavailable} scan roots.`);
  list(root, 'Caches and Xcode storage', health.caches, 'No cache locations configured.', (li, cache) => {
    li.textContent = `${cache.name} · ${size(cache.size)}`;
  });
  list(root, 'Docker storage', health.dockerStorage, 'No Docker usage reported.', (li, item) => { li.textContent = item; });
}

const rendered = new WeakMap();

export function render(root, { pcs, view }) {
  const signature = JSON.stringify([view, pcs.map((pc) => [pc.id, pc.name, pc.label, pc.status, pc.extensions?.health])]);
  if (rendered.get(root) === signature) return;
  rendered.set(root, signature);
  root.replaceChildren();
  if (view !== 'machine' && view !== 'storage') return;
  add(root, 'h2', view === 'machine' ? 'Development and services' : 'Repository and cache health');
  if (!pcs.length) add(root, 'p', 'No machines in this view.');
  for (const pc of pcs) {
    const section = add(root, 'section');
    section.style.cssText = 'padding: 1rem; margin-block: .75rem; border: 1px solid var(--line); border-radius: .6rem; background: var(--surface); overflow-wrap: anywhere';
    const health = pc.extensions?.health;
    const online = pc.status === 'online';
    add(section, 'h3', `${pc.name ?? pc.label ?? pc.id} · ${pc.status ?? 'status unavailable'}`);
    if (!health) {
      add(section, 'p', 'Health data unavailable.');
      continue;
    }
    if (Number.isFinite(health.collectedAt)) add(section, 'p', `Collected ${new Date(health.collectedAt).toLocaleString()}`);
    if (view === 'machine') machine(section, health, online);
    else storage(section, health);
  }
}
