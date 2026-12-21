// In-process link between the host's own push notifier (index.js) and the fleet
// agents engine, so the two never send the same thing twice:
//  - the legacy "Daily digest" folds in fleet lines instead of the engine sending a
//    second morning summary at the same time;
//  - the engine asks whether that digest will go out before deciding to send its own.
// Both sides live in this process; nothing here is reachable over HTTP.

let legacyDigest = null;
let fleetDigest = null;

export function registerLegacyDigest(fn) {
  legacyDigest = typeof fn === 'function' ? fn : null;
}

export function registerFleetDigest(fn) {
  fleetDigest = typeof fn === 'function' ? fn : null;
}

// True when the host's daily digest is enabled and at least one device wants it.
export function legacyDigestEnabled() {
  try { return Boolean(legacyDigest?.()); } catch { return false; }
}

// Plain-text lines about machines other than the host, for the legacy digest.
export function fleetDigestLines(now = Date.now()) {
  try {
    const lines = fleetDigest?.(now);
    return Array.isArray(lines) ? lines.filter((l) => typeof l === 'string' && l) : [];
  } catch {
    return [];
  }
}
