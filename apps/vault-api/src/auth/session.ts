import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

export interface SessionClaims {
  tenantId: string;
  userId: string;
  /** The API key that minted the session. */
  keyId: string;
  jti: string;
  issuedAt: number;
  /** Absolute expiry; used to bound a revocation entry to the token's remaining lifetime. */
  expiresAt: Date;
}

interface SigningKey {
  /** Names the secret in a token, so a token says which secret signed it. */
  kid: string;
  secret: string;
}

function signingKey(secret: string): SigningKey {
  const kid = createHmac('sha256', secret)
    .update('lockbox-session-key-id')
    .digest('hex')
    .slice(0, 8);
  return { kid, secret };
}

function sign(secret: string, signed: string): string {
  return createHmac('sha256', secret).update(signed).digest('base64url');
}

function isSignedBy(key: SigningKey, signed: string, signature: Buffer): boolean {
  const expected = Buffer.from(sign(key.secret, signed));
  // Compare byte lengths (not string lengths) so a multibyte signature cannot reach
  // timingSafeEqual with a mismatched buffer size and throw.
  return signature.length === expected.length && timingSafeEqual(signature, expected);
}

/**
 * Mints/verifies short-lived, HMAC-signed client tokens bound to (tenant, user) and to the
 * API key that minted them. The host app's backend mints one with its secret key; the browser
 * SDK/iframe present it instead of a browser-exposable public key plus a caller-supplied user
 * id. A token is `<kid>.<payload>.<signature>`, signed over `<kid>.<payload>`.
 */
export class SessionSigner {
  private readonly current: SigningKey;
  /** The current secret, then the one before it: tokens of both verify. */
  private readonly accepted: SigningKey[];

  constructor(secret: string, previousSecret?: string) {
    this.current = signingKey(secret);
    this.accepted = previousSecret ? [this.current, signingKey(previousSecret)] : [this.current];
  }

  mint(
    tenantId: string,
    userId: string,
    keyId: string,
    ttlSeconds: number,
    now: Date,
  ): { token: string; expiresAt: Date } {
    const iat = Math.floor(now.getTime() / 1000);
    const exp = iat + ttlSeconds;
    const payload = Buffer.from(
      JSON.stringify({ t: tenantId, u: userId, e: exp, i: iat, j: randomUUID(), k: keyId }),
      'utf8',
    ).toString('base64url');
    const signed = `${this.current.kid}.${payload}`;
    return {
      token: `${signed}.${sign(this.current.secret, signed)}`,
      expiresAt: new Date(exp * 1000),
    };
  }

  verify(token: string, now: Date): SessionClaims | null {
    const result = this.verifyForRevocation(token, now);
    return result === 'unverified' ? null : result;
  }

  // An expired session needs no work on logout. A session whose signature this replica
  // cannot verify may still be live on another replica during a signing key change.
  verifyForRevocation(token: string, now: Date): SessionClaims | 'unverified' | null {
    const [kid, payload, signature, ...rest] = token.split('.');
    if (kid === undefined || payload === undefined || signature === undefined) return null;
    if (rest.length > 0) return null;
    const presented = Buffer.from(signature);
    const signed = `${kid}.${payload}`;
    // Two secrets can share a key id, so every secret the id names is tried.
    const verified = this.accepted.some(
      (key) => key.kid === kid && isSignedBy(key, signed, presented),
    );
    if (!verified) return 'unverified';

    let claims: unknown;
    try {
      claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch {
      return null;
    }
    if (typeof claims !== 'object' || claims === null) return null;
    const { t, u, e, i, j, k } = claims as Record<string, unknown>;
    if (typeof t !== 'string' || typeof u !== 'string' || typeof e !== 'number') return null;
    if (typeof j !== 'string' || j === '') return null;
    if (typeof k !== 'string' || k === '') return null;
    if (e * 1000 <= now.getTime()) return null;
    return {
      tenantId: t,
      userId: u,
      keyId: k,
      jti: j,
      issuedAt: typeof i === 'number' ? i : 0,
      expiresAt: new Date(e * 1000),
    };
  }
}
