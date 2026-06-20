import RedisMock from 'ioredis-mock';
import { afterEach, describe, expect, it } from 'vitest';
import { RedisCvvStore } from './redis.js';

const redis = new RedisMock();
const store = new RedisCvvStore(redis);

afterEach(async () => {
  await redis.flushall();
});

describe('RedisCvvStore', () => {
  it('stores and retrieves within the window', async () => {
    const now = new Date('2030-01-01T00:00:00Z');
    const expiresAt = await store.put('t:card', 'ref-1', 3600, now);
    expect(expiresAt.getTime()).toBe(now.getTime() + 3_600_000);
    const session = await store.get('t:card', now);
    expect(session?.vaultRef).toBe('ref-1');
  });

  it('returns null once the window has passed', async () => {
    const now = new Date('2030-01-01T00:00:00Z');
    await store.put('t:card', 'ref-1', 3600, now);
    const later = new Date(now.getTime() + 3_601_000);
    expect(await store.get('t:card', later)).toBeNull();
  });

  it('deletes a session', async () => {
    const now = new Date('2030-01-01T00:00:00Z');
    await store.put('t:card', 'ref-1', 3600, now);
    await store.delete('t:card');
    expect(await store.get('t:card', now)).toBeNull();
  });
});
