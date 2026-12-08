// Partial-failure isolation for the sampling loop: when a collector throws or rejects,
// reuse its last good value so one flaky data source cannot blank the whole snapshot.
export function createIsolator(log = console.error) {
  const lastGood = new Map();
  const failing = new Set();

  function ok(key, value) {
    lastGood.set(key, value);
    if (failing.delete(key)) log(`[collector] ${key} recovered`);
    return value;
  }

  function fail(key, err) {
    if (!failing.has(key)) log(`[collector] ${key} failed: ${err?.message || err}`); // once per outage
    failing.add(key);
    if (lastGood.has(key)) return lastGood.get(key);
    throw err;
  }

  // Async collector (promise or function returning one).
  async function run(key, work) {
    try {
      return ok(key, await (typeof work === 'function' ? work() : work));
    } catch (err) {
      return fail(key, err);
    }
  }

  // Synchronous collector with a fallback used until a good value exists.
  function runSync(key, fn, fallback) {
    try {
      return ok(key, fn());
    } catch (err) {
      try { return fail(key, err); } catch { return fallback; }
    }
  }

  return { run, runSync, failing };
}
