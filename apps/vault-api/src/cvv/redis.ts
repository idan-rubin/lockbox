import type { Redis } from 'ioredis';
import { z } from 'zod';
import type { CvvSession, CvvStore } from './store.js';

const payloadSchema = z.object({ vaultRef: z.string(), expiresAt: z.string() });

/**
 * Redis-backed transient CVV store. Native key expiry (EX) guarantees the CVV reference
 * self-destructs at the end of its window; the explicit expiry check is defense in depth.
 */
export class RedisCvvStore implements CvvStore {
  constructor(private readonly redis: Redis) {}

  private redisKey(key: string): string {
    return `lockbox:cvv:${key}`;
  }

  async put(key: string, vaultRef: string, ttlSeconds: number, now: Date): Promise<Date> {
    const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);
    await this.redis.set(
      this.redisKey(key),
      JSON.stringify({ vaultRef, expiresAt: expiresAt.toISOString() }),
      'EX',
      ttlSeconds,
    );
    return expiresAt;
  }

  async get(key: string, now: Date): Promise<CvvSession | null> {
    const raw = await this.redis.get(this.redisKey(key));
    if (raw === null) return null;
    const session = payloadSchema.parse(JSON.parse(raw));
    const expiresAt = new Date(session.expiresAt);
    if (expiresAt.getTime() <= now.getTime()) {
      await this.delete(key);
      return null;
    }
    return { vaultRef: session.vaultRef, expiresAt };
  }

  async delete(key: string): Promise<void> {
    await this.redis.del(this.redisKey(key));
  }

  async ping(): Promise<boolean> {
    try {
      return (await this.redis.ping()) === 'PONG';
    } catch {
      return false;
    }
  }
}
