import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseCodexFile } from '../src/collectors/usage.js';
import { buildResolver, summarizeUsage, budgetConditions } from '../src/collectors/usageCore.js';

test('Codex cumulative totals become daily project usage and budget spending', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-usage-'));
  try {
    const file = path.join(dir, 'rollout.jsonl');
    const event = (timestamp, input, cached, output) => ({ timestamp, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } } } });
    await writeFile(file, [
      { type: 'session_meta', payload: { cwd: '/project' } },
      event('2026-12-06T12:00:00Z', 100, 40, 20),
      event('2026-12-07T12:00:00Z', 160, 70, 30),
      event('2026-12-07T12:01:00Z', 160, 70, 30),
    ].map(JSON.stringify).join('\n'));
    const records = [...(await parseCodexFile(file)).values()];
    assert.deepEqual(records.map(({ input, output, cacheRead }) => [input, output, cacheRead]), [[60, 20, 40], [30, 10, 30], [0, 0, 0]]);
    const resolve = buildResolver([{ id: 'p', title: 'Project' }], [{ projectId: 'p', path: '/project' }]);
    const usage = summarizeUsage(records, resolve, { now: Date.parse('2026-12-07T15:00:00Z') });
    assert.equal(usage.projects[0].today.tokens, 40);
    assert.equal(usage.projects[0].week.tokens, 120);
    assert.equal(budgetConditions(usage, { daily: 40 })[0].raise, true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
