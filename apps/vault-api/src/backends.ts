import { randomUUID } from 'node:crypto';
import { type AuditStore, InMemoryAuditStore } from './audit/store.js';
import type { Redis } from 'ioredis';
import { hashSecret } from './auth/keys.js';
import {
  InMemorySessionRevocationStore,
  type SessionRevocationStore,
} from './auth/session-revocation.js';
import type { Config } from './config.js';
import { type CvvStore, InMemoryCvvStore } from './cvv/store.js';
import { InMemoryStore } from './store/memory.js';
import type { Store } from './store/types.js';

const REDIS_TIMEOUT_MS = 2000;

export interface Backends {
  store: Store;
  cvv: CvvStore;
  audit: AuditStore;
  revocations: SessionRevocationStore;
  redis?: Redis;
  dispose: () => Promise<void>;
}

/**
 * Select datastore implementations from config. Postgres + Redis are used when their URLs
 * are set; otherwise in-memory stores back local/dev/test. Postgres migrations run here.
 */
export async function createBackends(config: Config): Promise<Backends> {
  const disposers: Array<() => Promise<void>> = [];

  let store: Store;
  let audit: AuditStore = new InMemoryAuditStore();
  if (config.DATABASE_URL) {
    const [{ createPostgres }, { migrate }, { PostgresStore }, { PostgresAuditStore }] =
      await Promise.all([
        import('./db/client.js'),
        import('drizzle-orm/postgres-js/migrator'),
        import('./store/postgres.js'),
        import('./audit/postgres.js'),
      ]);
    const conn = createPostgres(config.DATABASE_URL);
    await migrate(conn.db, { migrationsFolder: config.LOCKBOX_MIGRATIONS_DIR });
    store = new PostgresStore(conn.db);
    audit = new PostgresAuditStore(conn.db);
    disposers.push(conn.close);
  } else {
    store = new InMemoryStore();
  }

  let cvv: CvvStore;
  let revocations: SessionRevocationStore;
  let redis: Redis | undefined;
  if (config.REDIS_URL) {
    const [{ default: IORedis }, { RedisCvvStore }, { RedisSessionRevocationStore }] =
      await Promise.all([
        import('ioredis'),
        import('./cvv/redis.js'),
        import('./auth/session-revocation-redis.js'),
      ]);
    // A silent Redis fails each command at the deadline and is reconnected, so requests
    // error instead of hanging and readiness takes the pod out of rotation.
    const client = new IORedis(config.REDIS_URL, {
      commandTimeout: REDIS_TIMEOUT_MS,
      socketTimeout: REDIS_TIMEOUT_MS,
    });
    redis = client;
    cvv = new RedisCvvStore(client);
    revocations = new RedisSessionRevocationStore(client);
    disposers.push(async () => {
      await client.quit().catch(() => client.disconnect());
    });
  } else {
    cvv = new InMemoryCvvStore();
    revocations = new InMemorySessionRevocationStore();
  }

  return {
    store,
    cvv,
    audit,
    revocations,
    redis,
    dispose: async () => {
      for (const disposer of disposers) await disposer();
    },
  };
}

/** Dev/e2e convenience: seed a tenant's key pair so the service is usable without an admin API. */
export async function seedApiKeys(store: Store, config: Config): Promise<void> {
  if (config.NODE_ENV === 'production') return;
  const { LOCKBOX_SEED_TENANT_ID, LOCKBOX_SEED_PUBLIC_KEY, LOCKBOX_SEED_SECRET_KEY } = config;
  if (!LOCKBOX_SEED_TENANT_ID || !LOCKBOX_SEED_PUBLIC_KEY || !LOCKBOX_SEED_SECRET_KEY) return;
  await ensureKey(store, LOCKBOX_SEED_TENANT_ID, 'public', LOCKBOX_SEED_PUBLIC_KEY);
  await ensureKey(store, LOCKBOX_SEED_TENANT_ID, 'secret', LOCKBOX_SEED_SECRET_KEY);
}

export interface SeedTenant {
  tenantId: string;
  publicKey: string;
  secretKey: string;
  mode?: string;
}

/** Idempotently ensure each tenant's public+secret key pair exists. Safe to re-run. */
export async function ensureSeedTenants(store: Store, seeds: SeedTenant[]): Promise<void> {
  for (const seed of seeds) {
    await ensureKey(store, seed.tenantId, 'public', seed.publicKey, seed.mode ?? 'test');
    await ensureKey(store, seed.tenantId, 'secret', seed.secretKey, seed.mode ?? 'test');
  }
}

async function ensureKey(
  store: Store,
  tenantId: string,
  kind: 'public' | 'secret',
  rawKey: string,
  mode = 'test',
): Promise<void> {
  const keyHash = hashSecret(rawKey);
  if (await store.findApiKeyByHash(keyHash)) return;
  await store.insertApiKey({ id: randomUUID(), tenantId, kind, keyHash, mode });
}
