import { createHash, timingSafeEqual } from 'node:crypto';

// SHA-256 hex digest for API keys / reveal tokens. Safe BECAUSE the inputs are >=128-bit
// random secrets (no KDF needed); never apply this to a user-chosen/low-entropy secret.
export function hashSecret(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Constant-time comparison of two hex digests of equal length. */
export function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}
