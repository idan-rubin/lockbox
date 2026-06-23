import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

export interface SessionClaims {
  tenantId: string;
  userId: string;
  jti: string;
  issuedAt: number;
  /** Absolute expiry; used to bound a revocation entry to the token's remaining lifetime. */
  expiresAt: Date;
}

/**
 * Mints/verifies short-lived, HMAC-signed client tokens bound to (tenant, user). The host
 * app's backend mints one with its secret key; the browser SDK/iframe present it instead of
 * a browser-exposable public key plus a caller-supplied user id.
 */
export class SessionSigner {
  constructor(private readonly secret: string) {}

  mint(
    tenantId: string,
    userId: string,
    ttlSeconds: number,
    now: Date,
  ): { token: string; expiresAt: Date } {
    const iat = Math.floor(now.getTime() / 1000);
    const exp = iat + ttlSeconds;
    const payload = Buffer.from(
      JSON.stringify({ t: tenantId, u: userId, e: exp, i: iat, j: randomUUID() }),
      'utf8',
    ).toString('base64url');
    return { token: `${payload}.${this.sign(payload)}`, expiresAt: new Date(exp * 1000) };
  }

  verify(token: string, now: Date): SessionClaims | null {
    const dot = token.indexOf('.');
    if (dot <= 0) return null;
    const payload = token.slice(0, dot);
    const sig = Buffer.from(token.slice(dot + 1));
    const expected = Buffer.from(this.sign(payload));
    // Compare byte lengths (not string lengths) so a multibyte signature cannot reach
    // timingSafeEqual with a mismatched buffer size and throw.
    if (sig.length !== expected.length) return null;
    if (!timingSafeEqual(sig, expected)) return null;

    let claims: { t?: unknown; u?: unknown; e?: unknown; i?: unknown; j?: unknown };
    try {
      claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as typeof claims;
    } catch {
      return null;
    }
    if (
      typeof claims.t !== 'string' ||
      typeof claims.u !== 'string' ||
      typeof claims.e !== 'number'
    ) {
      return null;
    }
    if (claims.e * 1000 <= now.getTime()) return null;
    return {
      tenantId: claims.t,
      userId: claims.u,
      jti: typeof claims.j === 'string' ? claims.j : '',
      issuedAt: typeof claims.i === 'number' ? claims.i : 0,
      expiresAt: new Date(claims.e * 1000),
    };
  }

  private sign(payload: string): string {
    return createHmac('sha256', this.secret).update(payload).digest('base64url');
  }
}
