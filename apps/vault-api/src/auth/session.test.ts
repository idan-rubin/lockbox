import { describe, expect, it } from 'vitest';
import { SessionSigner } from './session.js';

const signer = new SessionSigner('test-secret');
const now = new Date('2026-01-01T00:00:00Z');

describe('SessionSigner', () => {
  it('mints a token that verifies back to its claims', () => {
    const { token } = signer.mint('tenant-1', 'user-1', 900, now);
    const claims = signer.verify(token, now);
    expect(claims).toMatchObject({ tenantId: 'tenant-1', userId: 'user-1' });
    expect(typeof claims?.jti).toBe('string');
    expect(claims?.issuedAt).toBe(Math.floor(now.getTime() / 1000));
  });

  it('rejects an expired token', () => {
    const { token } = signer.mint('tenant-1', 'user-1', 900, now);
    expect(signer.verify(token, new Date(now.getTime() + 901_000))).toBeNull();
  });

  it('rejects a tampered signature', () => {
    const { token } = signer.mint('tenant-1', 'user-1', 900, now);
    const payload = token.slice(0, token.indexOf('.'));
    expect(signer.verify(`${payload}.deadbeef`, now)).toBeNull();
  });

  it('rejects a token signed with a different secret (no forgery)', () => {
    const { token } = new SessionSigner('attacker-secret').mint('tenant-1', 'user-1', 900, now);
    expect(signer.verify(token, now)).toBeNull();
  });

  it('returns null (does not throw) on a multibyte signature of equal string length', () => {
    const { token } = signer.mint('tenant-1', 'user-1', 900, now);
    const payload = token.slice(0, token.indexOf('.'));
    const multibyte = `${payload}.${'é'.repeat(43)}`;
    expect(() => signer.verify(multibyte, now)).not.toThrow();
    expect(signer.verify(multibyte, now)).toBeNull();
  });

  it('rejects a token with no separator', () => {
    expect(signer.verify('not-a-token', now)).toBeNull();
  });
});
