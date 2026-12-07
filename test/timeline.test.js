import assert from 'node:assert/strict';
import { test } from 'node:test';
import { downsample, foldTimeline } from '../src/collectors/timeline.js';

const T = Date.parse('2026-01-01T12:00:00Z');
const iso = (min) => new Date(T + min * 60000).toISOString();
const opts = { from: T, to: T + 120 * 60000 };

test('runs become lanes with outcome states; open runs end at now', () => {
  const out = foldTimeline({
    runs: [
      { id: 'a', thread: 't1', status: 'completed', start: iso(0), end: iso(10), title: 'One', project: 'P' },
      { id: 'b', thread: 't1', status: 'failed', start: iso(20), end: iso(30), title: 'One', project: 'P' },
      { id: 'c', thread: 't2', status: 'running', start: iso(100), end: null, title: 'Two', project: 'P' },
    ],
  }, opts);
  assert.equal(out.lanes.length, 2);
  assert.deepEqual(out.lanes[0].intervals.map((i) => i.state), ['finished', 'failed']);
  assert.equal(out.lanes[1].intervals[0].state, 'running');
  assert.equal(out.lanes[1].intervals[0].end, opts.to);
});

test('waiting intervals, total and longest wait; unresolved waits run to now', () => {
  const out = foldTimeline({
    runs: [{ id: 'a', thread: 't1', status: 'running', start: iso(0), end: null, title: 'One' }],
    requests: [
      { id: 'q1', thread: 't1', kind: 'command', start: iso(5), end: iso(15) },
      { id: 'q2', thread: 't1', kind: 'user_input', start: iso(100), end: null },
      { id: 'q3', thread: 'gone', kind: 'command', start: iso(1), end: iso(2) },
    ],
  }, opts);
  assert.equal(out.stats.waitingMs, 30 * 60000);
  assert.equal(out.stats.longestWaitMs, 20 * 60000);
  assert.equal(out.lanes[0].intervals.filter((i) => i.state === 'waiting').length, 2);
});

test('peak concurrency counts overlapping runs only', () => {
  const run = (id, a, b) => ({ id, thread: id, status: 'completed', start: iso(a), end: iso(b), title: id });
  const out = foldTimeline({ runs: [run('a', 0, 10), run('b', 5, 15), run('c', 10, 20), run('d', 30, 40)] }, opts);
  assert.equal(out.stats.peakConcurrency, 2);
  assert.deepEqual(out.concurrency.at(-1), [T + 40 * 60000, 0]);
});

test('clips to the window and tolerates empty or bad data', () => {
  assert.deepEqual(foldTimeline({}, opts).lanes, []);
  assert.equal(foldTimeline({}, opts).stats.peakConcurrency, 0);
  const out = foldTimeline({ runs: [
    { id: 'a', thread: 't', status: 'completed', start: iso(-60), end: iso(10), title: 'x' },
    { id: 'b', thread: 'u', status: 'completed', start: 'garbage', end: iso(10), title: 'y' },
  ] }, opts);
  assert.equal(out.lanes.length, 1);
  assert.equal(out.lanes[0].intervals[0].start, T);
});

test('lane cap keeps the most recent threads', () => {
  const runs = Array.from({ length: 5 }, (_, i) => ({ id: `r${i}`, thread: `t${i}`, status: 'completed', start: iso(i * 10), end: iso(i * 10 + 5), title: `t${i}` }));
  const out = foldTimeline({ runs }, { ...opts, maxLanes: 2 });
  assert.equal(out.laneCount, 5);
  assert.deepEqual(out.lanes.map((l) => l.id), ['t3', 't4']);
});

test('downsample averages into buckets', () => {
  const s = Array.from({ length: 100 }, (_, i) => [T + i * 1000, i % 2 ? 10 : 30, 50]);
  const out = downsample(s, T, T + 100000, 10);
  assert.equal(out.length, 10);
  assert.equal(out[0][1], 20);
});
