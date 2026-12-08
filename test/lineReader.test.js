import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { readLinesFrom } from '../src/collectors/lineReader.js';
import { parseCodexFile, parseCodexFrom, parseFile } from '../src/collectors/usage.js';

async function tmp(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'apm-lines-'));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test('readLinesFrom filters lines, handles unterminated tails and resumes by offset', async () => {
  await tmp(async (dir) => {
    const f = path.join(dir, 'a.jsonl');
    await writeFile(f, '{"k":"keep1"}\n{"k":"skip"}\n\n{"k":"keep2"}\n{"k":"kee');
    const seen = [];
    const off = await readLinesFrom(f, 0, (l) => seen.push(l), { needles: ['keep'] });
    assert.deepEqual(seen, ['{"k":"keep1"}', '{"k":"keep2"}']);
    // The torn tail is not consumed, so the next pass picks it up once it is complete.
    await appendFile(f, 'p3"}\n');
    const more = [];
    const off2 = await readLinesFrom(f, off, (l) => more.push(l), { needles: ['keep'] });
    assert.deepEqual(more, ['{"k":"keep3"}']);
    assert.ok(off2 > off);
    // A complete JSON line with no trailing newline is counted, as readline does.
    await appendFile(f, '{"k":"keep4"}');
    const tail = [];
    await readLinesFrom(f, off2, (l) => tail.push(l), { needles: ['keep'] });
    assert.deepEqual(tail, ['{"k":"keep4"}']);
  });
});

test('readLinesFrom spans chunk boundaries and multibyte characters', async () => {
  await tmp(async (dir) => {
    const f = path.join(dir, 'big.jsonl');
    const lines = Array.from({ length: 40 }, (_, i) => JSON.stringify({ i, pad: 'é'.repeat(40_000) }));
    await writeFile(f, `${lines.join('\n')}\n`);
    const seen = [];
    await readLinesFrom(f, 0, (l) => seen.push(l));
    assert.deepEqual(seen, lines);
  });
});

test('incremental Claude parsing equals a full parse', async () => {
  await tmp(async (dir) => {
    const f = path.join(dir, 'c.jsonl');
    const msg = (id, out) => `${JSON.stringify({ type: 'assistant', timestamp: '2026-12-07T10:00:00Z', cwd: '/x', message: { id, usage: { input_tokens: 1, output_tokens: out } } })}\n`;
    await writeFile(f, msg('a', 1) + msg('a', 5) + '{"type":"user"}\n' + msg('b', 2));
    const first = await parseFile(f);
    await appendFile(f, msg('c', 3) + msg('b', 9));
    const inc = await parseFile(f, first.byId, first.offset);
    const full = await parseFile(f);
    assert.deepEqual([...inc.byId], [...full.byId]);
    assert.equal(full.byId.get('b').output, 9);
    assert.equal(inc.offset, full.offset);
  });
});

test('incremental Codex parsing keeps cumulative state across passes', async () => {
  await tmp(async (dir) => {
    const f = path.join(dir, 'x.jsonl');
    const ev = (t, i, c, o) => `${JSON.stringify({ timestamp: t, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: i, cached_input_tokens: c, output_tokens: o } } } })}\n`;
    const meta = `${JSON.stringify({ type: 'session_meta', payload: { cwd: '/proj' } })}\n`;
    await writeFile(f, meta + ev('2026-12-07T10:00:00Z', 100, 40, 10));
    const records = new Map();
    const st = { cwd: null, previous: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 } };
    const off = await parseCodexFrom(f, records, st, 0);
    await appendFile(f, ev('2026-12-07T10:05:00Z', 160, 60, 25));
    await parseCodexFrom(f, records, st, off);
    const full = await parseCodexFile(f);
    assert.deepEqual([...records.values()], [...full.values()]);
    assert.equal(full.size, 2);
    assert.equal([...full.values()][1].cwd, '/proj');
  });
});
