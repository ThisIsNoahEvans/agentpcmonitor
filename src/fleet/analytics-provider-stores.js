import { readdir, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expandHome } from '../env.js';
import { loadAntigravityWorkspaces, parseAntigravityFile, parseCursorDb, parseOpenCodeDb } from '../collectors/usage.js';

const metadata = { includeMetadata: true };

async function directories(root, optional = false) {
  try {
    return (await readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch (error) {
    if (optional && error.code === 'ENOENT') return [];
    throw error;
  }
}

async function readStore(kind, root, since, coverage) {
  if (kind === 'opencode') return [parseOpenCodeDb(path.join(root, 'opencode.db'), since, metadata)];
  const result = [];
  async function read(fn, optional = false) {
    try { result.push(await fn()); }
    catch (error) {
      if (!optional || error.code !== 'ENOENT') coverage.incomplete = true;
    }
  }
  if (kind === 'cursor') {
    for (const project of await directories(path.join(root, 'projects'))) {
      const sdk = path.join(root, 'projects', project, 'sdk-agent-store');
      let stores;
      try { stores = await directories(sdk, true); }
      catch { coverage.incomplete = true; continue; }
      for (const store of stores) {
        await read(() => parseCursorDb(path.join(sdk, store, 'index.db'), since, metadata));
      }
    }
  } else {
    const brain = path.join(root, 'brain');
    const conversations = await directories(brain);
    let workspaces;
    try { workspaces = loadAntigravityWorkspaces(path.join(root, 'conversation_summaries.db'), { strict: true }); }
    catch { coverage.incomplete = true; }
    for (const convId of conversations) {
      const transcript = path.join(brain, convId, '.system_generated', 'logs', 'transcript.jsonl');
      await read(() => parseAntigravityFile(transcript, { ...metadata, convId, cwd: workspaces?.get(convId) ?? null }), true);
    }
  }
  return result;
}

function storesFor(account) {
  switch (account.driver ?? account.kind) {
    case 'antigravity': {
      const cli = expandHome(process.env.ANTIGRAVITY_CLI_HOME);
      return ['antigravity', [account.acpDir, cli ?? path.join(os.homedir(), '.gemini', 'antigravity-cli')], !cli && Boolean(account.acpDir)];
    }
    case 'opencode': return ['opencode', [account.dataDir]];
    case 'cursor': return ['cursor', [account.homeDir]];
    default: return [];
  }
}

export async function scanProviderStores(accounts, since) {
  const stores = new Map();
  const sources = new Map();
  for (const account of accounts) {
    const [kind, roots, optionalDefault] = storesFor(account);
    if (!kind) continue;
    const coverage = sources.get(kind) ?? { provider: account.provider, incomplete: false };
    sources.set(kind, coverage);
    for (const [index, root] of roots.entries()) {
      if (!root) continue;
      const optional = optionalDefault && index === 1;
      const canonical = await realpath(root).catch(() => path.resolve(root));
      const key = JSON.stringify([kind, canonical]);
      const store = stores.get(key) ?? { kind, root: canonical, coverage, denied: false, optional };
      store.optional &&= optional;
      store.denied ||= account.usageAccess === 'denied';
      stores.set(key, store);
    }
    if (account.usageAccess === 'denied' || !roots.some(Boolean)) coverage.incomplete = true;
  }
  const records = new Map();
  for (const { kind, root, coverage, denied, optional } of stores.values()) {
    if (denied) continue;
    try {
      for (const store of await readStore(kind, root, since, coverage)) {
        for (const [id, event] of store) {
          if (event.ts < since || typeof event.session !== 'string' || !event.session) continue;
          const counts = [event.input, event.output, event.cacheRead, event.cacheWrite];
          if (!counts.every((count) => Number.isSafeInteger(count) && count >= 0)) continue;
          const key = JSON.stringify([kind, event.session, id]);
          if (records.get(key)?.ts > event.ts) continue;
          const model = typeof event.model === 'string' && event.model ? event.model : null;
          records.set(key, { ...event, model, id, provider: coverage.provider });
        }
      }
    } catch (error) {
      if (!optional || error.code !== 'ENOENT') coverage.incomplete = true;
    }
  }
  return { records: [...records.values()], sources: [...sources.values()] };
}
