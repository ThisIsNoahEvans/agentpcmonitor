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
      .map(r => ({ accountId: a.id, account: a.label, provider: a.provider, ...r })))
    .sort((a, b) => (Date.parse(a.expiresAt) || Infinity) - (Date.parse(b.expiresAt) || Infinity));
}
