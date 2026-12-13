import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { SessionSigner } from './session.js';

const SECRET = 'test-secret';
const PREVIOUS = 'the-secret-before-this-one';
const KEY_ID = 'key-1';
const signer = new SessionSigner(SECRET);
const now = new Date('2026-01-01T00:00:00Z');
const expiry = Math.floor(now.getTime() / 1000) + 900;

function kidOf(secret: string): string {
  return createHmac('sha256', secret).update('lockbox-session-key-id').digest('hex').slice(0, 8);
}

function encode(claims: object): string {
  return Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
}

function signature(secret: string, signed: string): string {
  return createHmac('sha256', secret).update(signed).digest('base64url');
}

/** A token in the current format, signed with `secret` under the key id `kid`. */
function tokenOf(secret: string, claims: object, kid = kidOf(secret)): string {
  const signed = `${kid}.${encode(claims)}`;
  return `${signed}.${signature(secret, signed)}`;
}

const claims = { t: 'tenant-1', u: 'user-1', e: expiry, i: expiry - 900, j: 'jti-1', k: KEY_ID };

function mint(from: SessionSigner = signer): string {
  return from.mint('tenant-1', 'user-1', KEY_ID, 900, now).token;
}

describe('SessionSigner', () => {
  it('mints a token that verifies back to its claims', () => {
    const { token, expiresAt } = signer.mint('tenant-1', 'user-1', KEY_ID, 900, now);
    const verified = signer.verify(token, now);
    expect(verified).toMatchObject({
      tenantId: 'tenant-1',
      userId: 'user-1',
      keyId: KEY_ID,
      issuedAt: Math.floor(now.getTime() / 1000),
      expiresAt,
    });
    expect(verified?.jti).toMatch(/^[0-9a-f-]{36}$/);
    expect(expiresAt).toEqual(new Date(expiry * 1000));
  });

  it('mints a token of a key id, a payload and a signature over both', () => {
    const parts = mint().split('.');
    expect(parts).toHaveLength(3);
    const [kid = '', payload = '', sig] = parts;
    expect(kid).toBe(kidOf(SECRET));
    expect(kid).toMatch(/^[0-9a-f]{8}$/);
    expect(sig).toBe(signature(SECRET, `${kid}.${payload}`));
    expect(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))).toMatchObject({
      t: 'tenant-1',
      u: 'user-1',
      k: KEY_ID,
      e: expiry,
    });
  });

  it('accepts a token it builds by hand in the same format', () => {
    expect(signer.verify(tokenOf(SECRET, claims), now)).toEqual({
      tenantId: 'tenant-1',
      userId: 'user-1',
      keyId: KEY_ID,
      jti: 'jti-1',
      issuedAt: expiry - 900,
      expiresAt: new Date(expiry * 1000),
    });
  });

  it('rejects an expired token', () => {
    expect(signer.verify(mint(), new Date(now.getTime() + 899_000))).not.toBeNull();
    expect(signer.verify(mint(), new Date(now.getTime() + 900_000))).toBeNull();
  });

  it('rejects a tampered signature', () => {
    const [kid, payload] = mint().split('.');
    expect(signer.verify(`${kid}.${payload}.deadbeef`, now)).toBeNull();
  });

  it('rejects a payload that was changed after it was signed', () => {
    const [kid, , sig] = mint().split('.');
    const other = encode({ ...claims, u: 'user-2' });
    expect(signer.verify(`${kid}.${other}.${sig}`, now)).toBeNull();
  });

  it('rejects a token signed with a secret it does not hold', () => {
    expect(signer.verify(mint(new SessionSigner('another-secret')), now)).toBeNull();
    // The same token under the key id of the secret it does hold.
    expect(signer.verify(tokenOf('another-secret', claims, kidOf(SECRET)), now)).toBeNull();
  });

  it('accepts a token signed with the previous secret and mints with the current one', () => {
    const rotated = new SessionSigner(SECRET, PREVIOUS);
    const before = mint(new SessionSigner(PREVIOUS));
    expect(before.split('.')[0]).toBe(kidOf(PREVIOUS));
    expect(rotated.verify(before, now)).toMatchObject({ userId: 'user-1', keyId: KEY_ID });
    expect(signer.verify(before, now)).toBeNull();

    const after = mint(rotated);
    expect(after.split('.')[0]).toBe(kidOf(SECRET));
    expect(signer.verify(after, now)).not.toBeNull();
    expect(new SessionSigner(PREVIOUS).verify(after, now)).toBeNull();
  });

  it('rejects a token whose key id was swapped for the other secret it holds', () => {
    const rotated = new SessionSigner(SECRET, PREVIOUS);
    const [, payload, sig] = mint(rotated).split('.');
    expect(rotated.verify(`${kidOf(PREVIOUS)}.${payload}.${sig}`, now)).toBeNull();
    const [, oldPayload, oldSig] = mint(new SessionSigner(PREVIOUS)).split('.');
    expect(rotated.verify(`${kidOf(SECRET)}.${oldPayload}.${oldSig}`, now)).toBeNull();
  });

  it('checks a token against the secret its key id names and no other', () => {
    const rotated = new SessionSigner(SECRET, PREVIOUS);
    expect(rotated.verify(tokenOf(SECRET, claims, kidOf(PREVIOUS)), now)).toBeNull();
    expect(rotated.verify(tokenOf(PREVIOUS, claims, kidOf(SECRET)), now)).toBeNull();
    // A key id that names neither secret, on a token one of them signed.
    expect(rotated.verify(tokenOf(SECRET, claims, 'ffffffff'), now)).toBeNull();
    expect(rotated.verify(tokenOf(SECRET, claims, ''), now)).toBeNull();
  });

  it('rejects a token in the two-part format that was used before', () => {
    const payload = encode(claims);
    expect(signer.verify(`${payload}.${signature(SECRET, payload)}`, now)).toBeNull();
  });

  it('rejects a token of more than three parts', () => {
    const token = tokenOf(SECRET, claims);
    expect(signer.verify(`${token}.extra`, now)).toBeNull();
    expect(signer.verify(`extra.${token}`, now)).toBeNull();
  });

  it('rejects a token that does not name the API key that minted it', () => {
    const { k: _k, ...withoutKey } = claims;
    expect(signer.verify(tokenOf(SECRET, withoutKey), now)).toBeNull();
    expect(signer.verify(tokenOf(SECRET, { ...claims, k: '' }), now)).toBeNull();
    expect(signer.verify(tokenOf(SECRET, { ...claims, k: 7 }), now)).toBeNull();
  });

  it('rejects a token without a session id', () => {
    const { j: _j, ...withoutId } = claims;
    expect(signer.verify(tokenOf(SECRET, withoutId), now)).toBeNull();
    expect(signer.verify(tokenOf(SECRET, { ...claims, j: '' }), now)).toBeNull();
  });

  it('rejects a signed payload that is not a JSON object of claims', () => {
    for (const json of ['not json', 'null', '7', '[]']) {
      const signed = `${kidOf(SECRET)}.${Buffer.from(json).toString('base64url')}`;
      const token = `${signed}.${signature(SECRET, signed)}`;
      expect(() => signer.verify(token, now)).not.toThrow();
      expect(signer.verify(token, now)).toBeNull();
    }
    expect(signer.verify(tokenOf(SECRET, { ...claims, t: 1 }), now)).toBeNull();
    expect(signer.verify(tokenOf(SECRET, { ...claims, u: null }), now)).toBeNull();
    expect(signer.verify(tokenOf(SECRET, { ...claims, e: 'later' }), now)).toBeNull();
  });

  it('returns null (does not throw) on a multibyte signature of equal string length', () => {
    const [kid, payload] = mint().split('.');
    const multibyte = `${kid}.${payload}.${'é'.repeat(43)}`;
    expect(() => signer.verify(multibyte, now)).not.toThrow();
    expect(signer.verify(multibyte, now)).toBeNull();
  });

  it('rejects a token with no separator', () => {
    expect(signer.verify('not-a-token', now)).toBeNull();
    expect(signer.verify('', now)).toBeNull();
  });

  it('ignores an empty previous secret', () => {
    const withEmpty = new SessionSigner(SECRET, '');
    expect(withEmpty.verify(mint(new SessionSigner('')), now)).toBeNull();
    expect(withEmpty.verify(mint(), now)).not.toBeNull();
  });
});
