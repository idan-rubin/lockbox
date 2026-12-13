import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { hashSecret } from '../auth/keys.js';
import type { Database } from '../db/client.js';
import * as schema from '../db/schema.js';
import { makeClock, testConfig } from '../test-helpers.js';
import { PostgresStore } from './postgres.js';

const SECRET_KEY = 'sk_test_a-key-for-a-new-service';

describe('a fresh vault database and the next startup', () => {
  const db = drizzle(new PGlite(), { schema });
  const store = new PostgresStore(db as unknown as Database);
  const seededTenant = randomUUID();
  const knownTenant = randomUUID();

  beforeAll(async () => {
    await migrate(db, { migrationsFolder: 'drizzle' });
    await store.ensureTenant(knownTenant, 'kept name');
    await store.setTenantStatus(knownTenant, 'suspended');
    const key = (tenantId: string, kind: 'public' | 'secret', keyHash: string) =>
      store.insertApiKey({ id: randomUUID(), tenantId, kind, keyHash, mode: 'test' });
    await key(seededTenant, 'secret', hashSecret(SECRET_KEY));
    await key(seededTenant, 'public', 'hash-of-a-public-key');
    await key(knownTenant, 'secret', 'hash-of-another-secret-key');
    await migrate(db, { migrationsFolder: 'drizzle' });
  });

  it('preserves both new and suspended tenants across startup', async () => {
    const rows = await db.select().from(schema.tenants);
    expect(rows.map(({ id, name, status }) => ({ id, name, status }))).toEqual(
      expect.arrayContaining([
        { id: seededTenant, name: seededTenant, status: 'active' },
        { id: knownTenant, name: 'kept name', status: 'suspended' },
      ]),
    );
    expect(rows).toHaveLength(2);
  });

  it('keeps the default expiry and address ranges unset', async () => {
    const rows = await db
      .select()
      .from(schema.apiKeys)
      .where(eq(schema.apiKeys.tenantId, seededTenant));
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({ expiresAt: null, allowedCidrs: null, revokedAt: null });
    }
    expect(await store.findApiKeyByHash(hashSecret(SECRET_KEY))).toMatchObject({
      tenantId: seededTenant,
      kind: 'secret',
      tenantStatus: 'active',
    });
  });

  it('accepts the secret key over HTTP after restart', async () => {
    const { app } = await buildApp({ config: testConfig(), store, clock: makeClock().now });
    const res = await app.inject({
      method: 'GET',
      url: '/api/v2/wallet/payment-methods',
      headers: { 'x-api-key': SECRET_KEY, 'x-user-id': 'user-1' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([]);
    await app.close();
  });
});
