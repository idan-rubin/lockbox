// Denylist of revoked session-token ids (jti) for stateless HMAC sessions. Each entry expires
// at the token's own exp, so the denylist never outlives the tokens it covers.
export interface SessionRevocationStore {
  revoke(jti: string, expiresAt: Date, now: Date): Promise<void>;
  isRevoked(jti: string, now: Date): Promise<boolean>;
}

export class InMemorySessionRevocationStore implements SessionRevocationStore {
  private readonly revoked = new Map<string, Date>();

  revoke(jti: string, expiresAt: Date, _now: Date): Promise<void> {
    if (jti) this.revoked.set(jti, expiresAt);
    return Promise.resolve();
  }

  isRevoked(jti: string, now: Date): Promise<boolean> {
    if (!jti) return Promise.resolve(false);
    const expiresAt = this.revoked.get(jti);
    if (!expiresAt) return Promise.resolve(false);
    if (expiresAt.getTime() <= now.getTime()) {
      this.revoked.delete(jti);
      return Promise.resolve(false);
    }
    return Promise.resolve(true);
  }
}
