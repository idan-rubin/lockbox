import RedisMock from 'ioredis-mock';
import { afterEach, describe, expect, it } from 'vitest';
import { RedisSessionRevocationStore } from './session-revocation-redis.js';

const redis = new RedisMock();
const store = new RedisSessionRevocationStore(redis);

afterEach(async () => {
  await redis.flushall();
});

describe('RedisSessionRevocationStore', () => {
  it('revokes a jti and reports it revoked', async () => {
    const now = new Date('2030-01-01T00:00:00Z');
    expect(await store.isRevoked('jti-1', now)).toBe(false);
    await store.revoke('jti-1', new Date(now.getTime() + 900_000), now);
    expect(await store.isRevoked('jti-1', now)).toBe(true);
  });

  it('does not store an already-expired revocation (ttl <= 0)', async () => {
    const now = new Date('2030-01-01T00:00:00Z');
    await store.revoke('jti-2', new Date(now.getTime() - 1000), now);
    expect(await store.isRevoked('jti-2', now)).toBe(false);
  });

  it('treats an empty jti as not revoked', async () => {
    expect(await store.isRevoked('', new Date())).toBe(false);
  });
});
