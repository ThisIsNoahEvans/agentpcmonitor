import { createHash } from 'node:crypto';

export function peerId(target) {
  return 'peer-' + createHash('sha256').update(target).digest('hex').slice(0, 24);
}
