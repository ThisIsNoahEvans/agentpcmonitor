import test from 'node:test';
import assert from 'node:assert/strict';
import { createPredictor, sample, summarize } from '../src/fleet/analytics.js';
import { DAY, parseEvent } from '../src/fleet/analytics-sources.js';

const now = Date.parse('2026-12-21T12:00:00Z');
const event = { id: 'event', session: 'session', provider: 'Codex', model: 'gpt', project: 'Project',
  ts: now - 1000, input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 };
const account = { id: 'codex', group: 'shared', provider: 'Codex', at: now, sessionUsedPct: 42,
  sessionResetsAt: new Date(now + DAY).toISOString() };
function pc(id, records, accounts = [account], status = 'online') {
  return { id, status, extensions: { analytics: { at: now, records, accounts, sources: [{ provider: 'Codex' }] } } };
}

test('deduplicates mirrored events and configured shared allowances across machines', () => {
  const pcs = [pc('a', [event]), pc('b', [event, { ...event, id: 'new' }])];
  const report = sample({ snapshot: { pcs }, now });
  assert.equal(report.all.periods[1].events, 2);
  assert.equal(report.byPC.a.periods[1].events, 1);
  assert.equal(report.byPC.b.periods[1].events, 2);
  assert.equal(report.all.allowances.length, 1);
  assert.equal(report.all.periods[1].cost, null);
  assert.equal(report.all.periods[1].unpriced, 2);
  assert.equal(report.all.modelHistory[0].models[0].name, 'gpt');
});

test('keeps unlinked accounts separate and describes offline and missing samples', () => {
  const unlinked = { ...account, group: null };
  const report = summarize([pc('a', [event], [unlinked]), pc('b', [event], [unlinked], 'offline'),
    { id: 'ssh', status: 'online' }], now);
  assert.equal(report.allowances.length, 2);
  assert.equal(report.allowances[1].stale, true);
  assert.equal(report.coverage[1].fresh, false);
  assert.equal(report.coverage[2].at, null);
});

test('applies exact model and provider rates and explicit attribution', () => {
  const old = { ...event, id: 'old', model: 'other', ts: now - 8 * DAY };
  const report = summarize([pc('a', [event, old])], now, {
    rates: { Codex: [4, 0, 0, 0], 'Codex/gpt': [2, 0, 0, 0] },
    attribution: { 'Codex/session': { thread: 'thread A', task: 'Issue 57', mergedPR: 'owner/repo#90' } },
  });
  assert.equal(report.periods[1].cost, 2);
  assert.equal(report.periods[7].cost, 2);
  assert.equal(report.periods[30].cost, 6);
  assert.equal(report.breakdowns.pr[0].name, 'owner/repo#90');
});

test('requires a rising rate in the same window and predicts only before reset', () => {
  const predict = createPredictor();
  const reset = now + DAY;
  assert.equal(predict('account', { used: 30, at: now - 600_000, reset }, now), null);
  assert.equal(predict('account', { used: 40, at: now, reset }, now), now + 3_600_000);
  assert.equal(predict('account', { used: 50, at: now, reset: now + 1000 }, now), null);
});

test('parses cumulative Codex usage with model changes and zero deltas', () => {
  const state = {};
  const parse = (type, payload) => parseEvent('Codex', JSON.stringify({ timestamp: new Date(now), type, payload }), state);
  parse('session_meta', { id: 'session', cwd: '/repo' });
  parse('turn_context', { model: 'first' });
  const count = (input) => parse('event_msg', { type: 'token_count', info: {
    total_token_usage: { input_tokens: input, cached_input_tokens: 5, output_tokens: 2 },
  } });
  assert.equal(count(10).input, 5);
  assert.equal(count(10), null);
  parse('turn_context', { model: 'second' });
  assert.equal(count(11).model, 'second');
});

test('parses Claude model and session fields without prompt content', () => {
  const parsed = parseEvent('Claude', JSON.stringify({ type: 'assistant', timestamp: new Date(now), sessionId: 's',
    message: { id: 'm', model: 'claude', content: 'private', usage: { input_tokens: 3, output_tokens: 7 } },
  }), {});
  assert.equal(parsed.model, 'claude');
  assert.equal(parsed.session, 's');
  assert.equal(parsed.output, 7);
  assert.equal(Object.hasOwn(parsed, 'content'), false);
});
