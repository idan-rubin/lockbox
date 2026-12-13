import type { Redis } from 'ioredis';
import type { SessionRevocationStore } from './session-revocation.js';

// Redis-backed revocation denylist; native EX expiry bounds each jti to the token's lifetime.
// Read errors propagate to authenticateBrowser, which logs and refuses the session.
export class RedisSessionRevocationStore implements SessionRevocationStore {
  constructor(private readonly redis: Redis) {}

  private key(jti: string): string {
    return `lockbox:session:revoked:${jti}`;
  }

  async revoke(jti: string, expiresAt: Date, now: Date): Promise<void> {
    if (!jti) return;
    const ttlSeconds = Math.ceil((expiresAt.getTime() - now.getTime()) / 1000);
    if (ttlSeconds <= 0) return;
    await this.redis.set(this.key(jti), '1', 'EX', ttlSeconds);
  }

  async isRevoked(jti: string, _now: Date): Promise<boolean> {
    if (!jti) return false;
    return (await this.redis.exists(this.key(jti))) === 1;
  }
}
