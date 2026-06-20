import { randomBytes } from 'node:crypto';
import { hashSecret } from './keys.js';

/**
 * Mint a single-use reveal token. The opaque token is returned to the caller once; only
 * its hash is persisted, so a database leak cannot be replayed to reveal a card.
 */
export function generateRevealToken(): { token: string; tokenHash: string } {
  const token = randomBytes(32).toString('base64url');
  return { token, tokenHash: hashSecret(token) };
}

export function hashRevealToken(token: string): string {
  return hashSecret(token);
}
