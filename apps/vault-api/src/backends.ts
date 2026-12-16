import { randomUUID } from 'node:crypto';
import { type AuditStore, InMemoryAuditStore } from './audit/store.js';
import type { FastifyBaseLogger } from 'fastify';
import type { Redis } from 'ioredis';
import { hashSecret } from './auth/keys.js';
import {
  InMemorySessionRevocationStore,
  type SessionRevocationStore,
} from './auth/session-revocation.js';
import type { Config } from './config.js';
import { type CvvStore, InMemoryCvvStore } from './cvv/store.js';
import type { RedisErrorLog } from './logging.js';
import { InMemoryStore } from './store/memory.js';
import type { Store, TenantStatus } from './store/types.js';
import type { VaultProvider } from './vault/provider.js';

const REDIS_TIMEOUT_MS = 2000;

export interface Backends {
  store: Store;
  cvv: CvvStore;
  audit: AuditStore;
  revocations: SessionRevocationStore;
  redis?: Redis;
  migrateCardMetadata?: (
    vault: VaultProvider,
    logger: FastifyBaseLogger,
    signal: AbortSignal,
  ) => Promise<void>;
  dispose: () => Promise<void>;
}

/**
 * Select datastore implementations from config. Postgres + Redis are used when their URLs
 * are set; otherwise in-memory stores back local/dev/test. Postgres migrations run here.
 * The errors the Redis client reports go to `redisErrors`. Without it the client library
 * prints each one as text on standard error.
 */
export async function createBackends(
  config: Config,
  redisErrors?: RedisErrorLog,
): Promise<Backends> {
  const disposers: Array<() => Promise<void>> = [];

  let store: Store;
  let migrateCardMetadata: Backends['migrateCardMetadata'];
  let audit: AuditStore = new InMemoryAuditStore();
  if (config.DATABASE_URL) {
    const [
      { createPostgres, withMigrationConnection },
      { migrate },
      { PostgresStore },
      { PostgresAuditStore },
    ] = await Promise.all([
      import('./db/client.js'),
      import('drizzle-orm/postgres-js/migrator'),
      import('./store/postgres.js'),
      import('./audit/postgres.js'),
    ]);
    await withMigrationConnection(config.DATABASE_URL, (db) =>
      migrate(db, { migrationsFolder: config.LOCKBOX_MIGRATIONS_DIR }),
    );
    const url = config.DATABASE_URL;
    migrateCardMetadata = async (vault, logger, signal) => {
      const { migrateCardMetadata: migrateRows, MIGRATION_CONCURRENCY } =
        await import('./db/card-metadata.js');
      await withMigrationConnection(
        url,
        (db) => migrateRows(db, vault, logger, signal),
        MIGRATION_CONCURRENCY,
      );
    };
    const conn = createPostgres(url);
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
      // Keep the RESP2 handshake. With RESP3, ioredis can extend both deadlines
      // when Redis announces maintenance.
      protocol: 2,
      commandTimeout: REDIS_TIMEOUT_MS,
      socketTimeout: REDIS_TIMEOUT_MS,
      // Reconnect for fresh requests. A queued or replayed write could overwrite a
      // newer CVV or charge a request twice after its caller already saw an error.
      enableOfflineQueue: false,
      autoResendUnfulfilledCommands: false,
      maxRetriesPerRequest: 0,
    });
    if (redisErrors) client.on('error', redisErrors.record);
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
    migrateCardMetadata,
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

/** What the seed found for one key. A key that was already stored is left exactly as it is. */
export interface SeededKey {
  kind: 'public' | 'secret';
  /** False when the key was already stored. */
  created: boolean;
  /** Set when the stored key is not this tenant's key of this kind: the seed has no effect. */
  storedElsewhere?: 'for another tenant' | 'as another kind of key';
  revokedAt: Date | null;
  expiresAt: Date | null;
}

export interface SeededTenant {
  tenantId: string;
  /** The status after the seed, which creates a missing row and changes no existing one. */
  status: TenantStatus | null;
  keys: SeededKey[];
}

/** Idempotently ensure each tenant's row and its public+secret key pair exist. Safe to re-run. */
export async function ensureSeedTenants(
  store: Store,
  seeds: SeedTenant[],
): Promise<SeededTenant[]> {
  const seeded: SeededTenant[] = [];
  for (const seed of seeds) {
    const keys = [
      await ensureKey(store, seed.tenantId, 'public', seed.publicKey, seed.mode ?? 'test'),
      await ensureKey(store, seed.tenantId, 'secret', seed.secretKey, seed.mode ?? 'test'),
    ];
    const status = await store.getTenantStatus(seed.tenantId);
    seeded.push({ tenantId: seed.tenantId, status, keys });
  }
  return seeded;
}

/** True when each key of the tenant is stored for it, as the kind of key it was seeded as. */
export function isSeeded(tenant: SeededTenant): boolean {
  return tenant.keys.every((key) => key.storedElsewhere === undefined);
}

/**
 * What the operator has to know after a seed that left something as it was: a key that is
 * stored for another tenant or as another kind of key, a key that stays revoked or keeps its
 * expiry, a tenant that is not active. Each line names the tenant and the kind of key, never
 * a key.
 */
export function seedNotes(seeded: SeededTenant[]): string[] {
  const notes: string[] = [];
  for (const { tenantId, status, keys } of seeded) {
    for (const key of keys) {
      if (key.storedElsewhere !== undefined) {
        notes.push(
          `tenant ${tenantId}: the ${key.kind} key is already stored ${key.storedElsewhere}; ` +
            'the seed stored nothing for it',
        );
      } else if (key.revokedAt !== null) {
        notes.push(
          `tenant ${tenantId}: the ${key.kind} key was already stored and is revoked; it stays revoked`,
        );
      } else if (key.expiresAt !== null) {
        notes.push(
          `tenant ${tenantId}: the ${key.kind} key was already stored with an expiry ` +
            `(${key.expiresAt.toISOString()}); the expiry stays`,
        );
      }
    }
    if (status !== 'active') {
      notes.push(
        `tenant ${tenantId}: the tenant is ${status ?? 'not registered'}; ` +
          'its keys are refused until it is active',
      );
    }
  }
  return notes;
}

// A key that is already stored is never replaced: it keeps its revocation and its expiry.
async function ensureKey(
  store: Store,
  tenantId: string,
  kind: 'public' | 'secret',
  rawKey: string,
  mode = 'test',
): Promise<SeededKey> {
  await store.ensureTenant(tenantId, tenantId);
  const keyHash = hashSecret(rawKey);
  const existing = await store.findApiKeyByHash(keyHash);
  if (existing && existing.tenantId !== tenantId) {
    // The dates of another tenant's key are not passed on.
    const storedElsewhere = 'for another tenant';
    return { kind, created: false, storedElsewhere, revokedAt: null, expiresAt: null };
  }
  if (existing && existing.kind !== kind) {
    const storedElsewhere = 'as another kind of key';
    return { kind, created: false, storedElsewhere, revokedAt: null, expiresAt: null };
  }
  if (existing) {
    const { revokedAt, expiresAt } = existing;
    return { kind, created: false, revokedAt, expiresAt };
  }
  await store.insertApiKey({ id: randomUUID(), tenantId, kind, keyHash, mode });
  return { kind, created: true, revokedAt: null, expiresAt: null };
}
