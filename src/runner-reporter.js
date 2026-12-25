// Runner-only installation. SSH readers always see one complete sample.
import { mkdir, writeFile, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { collectRunners } from './collectors/runners.js';

const dir = join(homedir(), '.cache', 'agentpcmonitor');
await mkdir(dir, { recursive: true, mode: 0o700 });
const file = join(dir, 'runners.json');
while (true) {
  const { runners } = await collectRunners();
  await writeFile(file + '.tmp', JSON.stringify({ at: Date.now(), runners }), { mode: 0o600 });
  await rename(file + '.tmp', file);
  await delay(10000);
}
