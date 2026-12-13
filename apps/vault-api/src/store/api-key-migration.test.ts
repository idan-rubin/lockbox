import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { hashSecret } from '../auth/keys.js';
import type { Database } from '../db/client.js';
import * as schema from '../db/schema.js';
import { makeClock, testConfig } from '../test-helpers.js';
import { PostgresStore } from './postgres.js';

const MIGRATION = '0006_api_key_lifecycle';
const SECRET_KEY = 'sk_test_a-key-that-was-stored-before-the-migration';

interface Journal {
  entries: { tag: string }[];
}

/** A copy of the migrations folder that ends just before `tag`. */
async function migrationsBefore(tag: string): Promise<string> {
  const journal = JSON.parse(await readFile('drizzle/meta/_journal.json', 'utf8')) as Journal;
  const index = journal.entries.findIndex((entry) => entry.tag === tag);
  expect(index).toBeGreaterThan(-1);
  const earlier = journal.entries.slice(0, index);
  const dir = await mkdtemp(join(tmpdir(), 'lockbox-migrations-'));
  await mkdir(join(dir, 'meta'));
  await writeFile(
    join(dir, 'meta', '_journal.json'),
    JSON.stringify({ ...journal, entries: earlier }),
  );
  for (const entry of earlier) {
    await cp(join('drizzle', `${entry.tag}.sql`), join(dir, `${entry.tag}.sql`));
  }
  return dir;
}

describe('the API key lifecycle migration on a database that already holds keys', () => {
  const db = drizzle(new PGlite(), { schema });
  const store = new PostgresStore(db as unknown as Database);
  const seededTenant = randomUUID();
  const knownTenant = randomUUID();
  let before: string | undefined;

  beforeAll(async () => {
    before = await migrationsBefore(MIGRATION);
    await migrate(db, { migrationsFolder: before });
    const key = (tenantId: string, kind: string, keyHash: string) =>
      `INSERT INTO api_keys (id, tenant_id, kind, key_hash, mode)
       VALUES ('${randomUUID()}', '${tenantId}', '${kind}', '${keyHash}', 'test')`;
    await db.execute(key(seededTenant, 'secret', hashSecret(SECRET_KEY)));
    await db.execute(key(seededTenant, 'public', 'hash-of-a-public-key'));
    await db.execute(key(knownTenant, 'secret', 'hash-of-another-secret-key'));
    await db.execute(
      `INSERT INTO tenants (id, name, status) VALUES ('${knownTenant}', 'kept name', 'suspended')`,
    );

    await migrate(db, { migrationsFolder: 'drizzle' });
  });

  afterAll(async () => {
    if (before) await rm(before, { recursive: true, force: true });
  });

  it('gives every tenant that has keys one row, named by its id, and keeps a row that was there', async () => {
    const rows = await db.select().from(schema.tenants);
    expect(rows.map(({ id, name, status }) => ({ id, name, status }))).toEqual(
      expect.arrayContaining([
        { id: seededTenant, name: seededTenant, status: 'active' },
        { id: knownTenant, name: 'kept name', status: 'suspended' },
      ]),
    );
    expect(rows).toHaveLength(2);
  });

  it('leaves the keys that were there without an expiry and without ranges', async () => {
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

  it('keeps a key that was there working over HTTP', async () => {
    const { app } = await buildApp({ config: testConfig(), store, clock: makeClock().now });
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/wallet/payment-methods',
      headers: { 'x-api-key': SECRET_KEY, 'x-user-id': 'user-1' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([]);
    await app.close();
  });
});
