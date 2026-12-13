import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { beforeAll, describe, expect, it } from 'vitest';
import { hashSecret } from './auth/keys.js';
import {
  ensureSeedTenants,
  isSeeded,
  seedApiKeys,
  seedNotes,
  type SeedTenant,
} from './backends.js';
import type { Database } from './db/client.js';
import * as schema from './db/schema.js';
import { parseSeed } from './seed-input.js';
import { InMemoryStore } from './store/memory.js';
import { PostgresStore } from './store/postgres.js';
import type { ApiKeyRecord, Store } from './store/types.js';
import { testConfig } from './test-helpers.js';

function pgDatabase() {
  return drizzle(new PGlite(), { schema });
}

async function pgStore(): Promise<Store> {
  const db = pgDatabase();
  await migrate(db, { migrationsFolder: 'drizzle' });
  return new PostgresStore(db as unknown as Database);
}

const impls: Array<[string, () => Promise<Store>]> = [
  ['InMemoryStore', () => Promise.resolve(new InMemoryStore())],
  ['PostgresStore', pgStore],
];

function newSeed(mode?: string): SeedTenant {
  return {
    tenantId: randomUUID(),
    publicKey: `pk_test_${randomUUID()}`,
    secretKey: `sk_test_${randomUUID()}`,
    ...(mode ? { mode } : {}),
  };
}

async function storedKey(store: Store, rawKey: string): Promise<ApiKeyRecord> {
  const key = await store.findApiKeyByHash(hashSecret(rawKey));
  if (!key) throw new Error('the key is not stored');
  return key;
}

const AT = new Date('2030-01-01T00:00:00.000Z');

describe.each(impls)('seeding tenants: %s', (_name, make) => {
  let store: Store;
  beforeAll(async () => {
    store = await make();
  });

  it('recognizes the same tenant when an uppercase UUID is seeded again', async () => {
    const tenantId = 'ABCDEFAB-1234-4000-ABCD-123456ABCDEF';
    const source = JSON.stringify([{ ...newSeed(), tenantId }]);
    const first = await ensureSeedTenants(store, parseSeed(source));
    const again = await ensureSeedTenants(store, parseSeed(source));
    expect(first[0]?.tenantId).toBe(tenantId.toLowerCase());
    expect(first[0]?.keys.map((key) => key.created)).toEqual([true, true]);
    expect(again.map(isSeeded)).toEqual([true]);
    expect(again[0]?.keys.map((key) => key.created)).toEqual([false, false]);
    expect(seedNotes(again)).toEqual([]);
    expect(await store.listApiKeys(tenantId.toLowerCase())).toHaveLength(2);
  });

  it('stores both keys by hash and leaves the tenant with an active row named by its id', async () => {
    const seed = newSeed('live');
    const seeded = await ensureSeedTenants(store, [seed]);

    expect(seeded).toEqual([
      {
        tenantId: seed.tenantId,
        status: 'active',
        keys: [
          { kind: 'public', created: true, revokedAt: null, expiresAt: null },
          { kind: 'secret', created: true, revokedAt: null, expiresAt: null },
        ],
      },
    ]);
    expect(seedNotes(seeded)).toEqual([]);
    expect(seeded.map(isSeeded)).toEqual([true]);
    expect(await store.getTenantStatus(seed.tenantId)).toBe('active');
    expect(await storedKey(store, seed.secretKey)).toMatchObject({
      tenantId: seed.tenantId,
      kind: 'secret',
      mode: 'live',
      revokedAt: null,
      expiresAt: null,
      allowedCidrs: null,
      tenantStatus: 'active',
    });
    expect(await storedKey(store, seed.publicKey)).toMatchObject({ kind: 'public', mode: 'live' });
    const stored = JSON.stringify(await store.listApiKeys(seed.tenantId));
    expect(stored).not.toContain(seed.secretKey);
    expect(stored).not.toContain(seed.publicKey);
  });

  it('stores nothing a second time when it is run again', async () => {
    const seed = newSeed();
    await ensureSeedTenants(store, [seed]);
    const before = await store.listApiKeys(seed.tenantId);

    const again = await ensureSeedTenants(store, [seed]);
    expect(again).toEqual([
      {
        tenantId: seed.tenantId,
        status: 'active',
        keys: [
          { kind: 'public', created: false, revokedAt: null, expiresAt: null },
          { kind: 'secret', created: false, revokedAt: null, expiresAt: null },
        ],
      },
    ]);
    expect(seedNotes(again)).toEqual([]);
    expect(await store.listApiKeys(seed.tenantId)).toEqual(before);
    expect(before).toHaveLength(2);
  });

  it('leaves a revoked key revoked when it is run again, and says so', async () => {
    const seed = newSeed();
    await ensureSeedTenants(store, [seed]);
    const { id } = await storedKey(store, seed.secretKey);
    expect(await store.revokeApiKey(id, AT)).toBe(true);

    const again = await ensureSeedTenants(store, [seed]);
    expect(again[0]?.keys).toEqual([
      { kind: 'public', created: false, revokedAt: null, expiresAt: null },
      { kind: 'secret', created: false, revokedAt: AT, expiresAt: null },
    ]);
    expect(seedNotes(again)).toEqual([
      `tenant ${seed.tenantId}: the secret key was already stored and is revoked; it stays revoked`,
    ]);
    expect(await storedKey(store, seed.secretKey)).toMatchObject({ id, revokedAt: AT });
    expect(await store.listApiKeys(seed.tenantId)).toHaveLength(2);
  });

  it('leaves the expiry of a key as it is when it is run again, and says so', async () => {
    const seed = newSeed();
    await ensureSeedTenants(store, [seed]);
    const { id } = await storedKey(store, seed.publicKey);
    expect(await store.setApiKeyExpiry(id, AT)).toBe(true);

    const again = await ensureSeedTenants(store, [seed]);
    expect(again[0]?.keys).toEqual([
      { kind: 'public', created: false, revokedAt: null, expiresAt: AT },
      { kind: 'secret', created: false, revokedAt: null, expiresAt: null },
    ]);
    expect(seedNotes(again)).toEqual([
      `tenant ${seed.tenantId}: the public key was already stored with an expiry ` +
        '(2030-01-01T00:00:00.000Z); the expiry stays',
    ]);
    expect((await storedKey(store, seed.publicKey)).expiresAt).toEqual(AT);
  });

  it('leaves a suspended tenant suspended, and says so', async () => {
    const seed = newSeed();
    await ensureSeedTenants(store, [seed]);
    expect(await store.setTenantStatus(seed.tenantId, 'suspended')).toBe(true);

    const again = await ensureSeedTenants(store, [seed]);
    expect(again[0]?.status).toBe('suspended');
    expect(seedNotes(again)).toEqual([
      `tenant ${seed.tenantId}: the tenant is suspended; its keys are refused until it is active`,
    ]);
    expect(await store.getTenantStatus(seed.tenantId)).toBe('suspended');
  });

  it('stores nothing for a key that is already stored for another tenant, and says so', async () => {
    const first = newSeed();
    await ensureSeedTenants(store, [first]);
    await store.revokeApiKey((await storedKey(store, first.secretKey)).id, AT);
    const second = { ...newSeed(), secretKey: first.secretKey };

    const seeded = await ensureSeedTenants(store, [second]);

    expect(seeded).toEqual([
      {
        tenantId: second.tenantId,
        status: 'active',
        keys: [
          { kind: 'public', created: true, revokedAt: null, expiresAt: null },
          {
            kind: 'secret',
            created: false,
            storedElsewhere: 'for another tenant',
            revokedAt: null,
            expiresAt: null,
          },
        ],
      },
    ]);
    expect(seeded.map(isSeeded)).toEqual([false]);
    const said = seedNotes(seeded);
    expect(said).toEqual([
      `tenant ${second.tenantId}: the secret key is already stored for another tenant; ` +
        'the seed stored nothing for it',
    ]);
    for (const value of [first.tenantId, first.secretKey, hashSecret(first.secretKey)]) {
      expect(said.join()).not.toContain(value);
    }
    expect(await storedKey(store, first.secretKey)).toMatchObject({
      tenantId: first.tenantId,
      kind: 'secret',
      revokedAt: AT,
    });
    expect((await store.listApiKeys(second.tenantId)).map((key) => key.kind)).toEqual(['public']);
  });

  it('stores nothing for a key that is already stored as another kind of key, and says so', async () => {
    const seed = newSeed();
    await ensureSeedTenants(store, [seed]);
    const before = await store.listApiKeys(seed.tenantId);
    const swapped = { ...seed, publicKey: seed.secretKey, secretKey: seed.publicKey };

    const seeded = await ensureSeedTenants(store, [swapped]);

    const elsewhere = {
      created: false,
      storedElsewhere: 'as another kind of key',
      revokedAt: null,
      expiresAt: null,
    };
    expect(seeded[0]?.keys).toEqual([
      { kind: 'public', ...elsewhere },
      { kind: 'secret', ...elsewhere },
    ]);
    expect(seeded.map(isSeeded)).toEqual([false]);
    expect(seedNotes(seeded)).toEqual(
      ['public', 'secret'].map(
        (kind) =>
          `tenant ${seed.tenantId}: the ${kind} key is already stored as another kind of key; ` +
          'the seed stored nothing for it',
      ),
    );
    expect(await store.listApiKeys(seed.tenantId)).toEqual(before);
  });

  it('never puts a key into what it says', async () => {
    const seed = newSeed();
    await ensureSeedTenants(store, [seed]);
    await store.revokeApiKey((await storedKey(store, seed.secretKey)).id, AT);
    await store.setApiKeyExpiry((await storedKey(store, seed.publicKey)).id, AT);
    await store.setTenantStatus(seed.tenantId, 'suspended');

    const said = JSON.stringify(seedNotes(await ensureSeedTenants(store, [seed])));
    for (const value of [seed.secretKey, seed.publicKey, hashSecret(seed.secretKey)]) {
      expect(said).not.toContain(value);
    }
    expect(JSON.parse(said)).toHaveLength(3);
  });
});

describe('seeding a tenant whose keys are stored but that has no row', () => {
  const db = pgDatabase();
  const store = new PostgresStore(db as unknown as Database);

  beforeAll(async () => {
    await migrate(db, { migrationsFolder: 'drizzle' });
  });

  async function seededWithoutRow(): Promise<SeedTenant> {
    const seed = newSeed();
    await ensureSeedTenants(store, [seed]);
    await db.delete(schema.tenants).where(eq(schema.tenants.id, seed.tenantId));
    expect(await store.getTenantStatus(seed.tenantId)).toBeNull();
    return seed;
  }

  it('gives the tenant its row when the seed is run again', async () => {
    const seed = await seededWithoutRow();
    const again = await ensureSeedTenants(store, [seed]);
    expect(again[0]?.status).toBe('active');
    expect(await store.getTenantStatus(seed.tenantId)).toBe('active');
    expect((await storedKey(store, seed.secretKey)).tenantStatus).toBe('active');
  });

  it('gives the tenant its row from the development seed settings', async () => {
    const seed = await seededWithoutRow();
    await seedApiKeys(
      store,
      testConfig({
        LOCKBOX_SEED_TENANT_ID: seed.tenantId,
        LOCKBOX_SEED_PUBLIC_KEY: seed.publicKey,
        LOCKBOX_SEED_SECRET_KEY: seed.secretKey,
      }),
    );
    expect(await store.getTenantStatus(seed.tenantId)).toBe('active');
  });
});
