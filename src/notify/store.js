// Small JSON files for keys, subscriptions and alert state. Kept out of ~/.cache
// so storage cleanup can never sign the phone out of notifications.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { expandHome } from '../env.js';

export const DATA_DIR = expandHome(process.env.APM_DATA_DIR) || path.join(os.homedir(), '.local', 'share', 'agentpcmonitor');

const queues = new Map();

export async function readJson(name, fallback) {
  try {
    return JSON.parse(await fs.readFile(path.join(DATA_DIR, name), 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') console.error(`[store] could not read ${name}: ${err.message}`);
    return fallback;
  }
}

// Atomic, owner-only, and serialised per file.
export function writeJson(name, value) {
  const data = JSON.stringify(value);
  const next = (queues.get(name) || Promise.resolve()).then(async () => {
    const file = path.join(DATA_DIR, name);
    await fs.mkdir(DATA_DIR, { recursive: true, mode: 0o700 });
    await fs.writeFile(`${file}.tmp`, data, { mode: 0o600 });
    await fs.rename(`${file}.tmp`, file);
  }).catch((err) => console.error(`[store] could not write ${name}: ${err.message}`));
  queues.set(name, next);
  return next;
}
