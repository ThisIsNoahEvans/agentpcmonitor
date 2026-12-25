import { createHash } from 'node:crypto';

// Expose a reference bound to this account, never the provider grant ID.
// Codex instances can report just a balance and redeem the next credit.
export function resetOptions(acc, { resetCredits: credits, windows }, now = Date.now()) {
  if (!(credits?.availableCount > 0) || !['claude', 'codex'].includes(acc.kind)) return [];
  const options = credits.options?.length ? credits.options : [{
    creditId: credits.nextCreditId, expiresAt: credits.nextExpiresAt,
    label: 'Next reset', availableCount: credits.availableCount,
  }];
  return options.flatMap(({ creditId, label, description, expiresAt, availableCount }) => {
    if (!Number.isSafeInteger(availableCount) || availableCount <= 0 ||
        (expiresAt != null && !(Date.parse(expiresAt) > now)) ||
        (acc.kind === 'claude' && !creditId)) return [];
    const ref = createHash('sha256').update(JSON.stringify([
      acc.id, acc.kind, creditId, availableCount, expiresAt,
      creditId ? null : windows.map(w => w.resetsAt),
    ])).digest('hex');
    return [{ creditId, reset: { ref, label, description, availableCount, expiresAt: expiresAt ?? null } }];
  });
}

export function listResets(limits, now = Date.now()) {
  return (limits?.accounts || []).flatMap(a => a.stale ? [] :
    (a.resets || []).filter(r => !r.expiresAt || Date.parse(r.expiresAt) > now)
      .map(r => ({ accountId: a.id, account: a.label, provider: a.provider, ...r, verified: !a.resetUnverified, redeemable: r.redeemable === true && !a.resetUnverified })))
    .sort((a, b) => (Date.parse(a.expiresAt) || Infinity) - (Date.parse(b.expiresAt) || Infinity));
}

// Claude includes banked grants only when the usage request asks for them.
// Missing data is not an authoritative zero.
export function claudeCredits(program, now = Date.now()) {
  if (program?.eligible === false) return { availableCount: 0, options: [] };
  if (program?.eligible !== true || !Array.isArray(program.grants)) return null;
  const options = [];
  for (const grant of program.grants) {
    if (!grant?.usable_now || grant.paused || typeof grant.id !== 'string' || !grant.id ||
        !Number.isSafeInteger(grant.resets_left) || grant.resets_left < 1 ||
        (grant.ends_at != null && !(Date.parse(grant.ends_at) > now))) continue;
    const labels = { session: '5-hour reset', weekly: 'Weekly reset', full: 'Full reset' };
    const label = grant.gives_back_weekly ? 'Fable reset' : Object.hasOwn(labels, grant.type) ? labels[grant.type] : 'Claude reset';
    options.push({ creditId: grant.id, label, expiresAt: grant.ends_at ? new Date(grant.ends_at).toISOString() : null,
      availableCount: grant.resets_left });
  }
  return { availableCount: options.reduce((n, o) => n + o.availableCount, 0), options };
}
