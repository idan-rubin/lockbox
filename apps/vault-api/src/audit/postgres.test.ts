import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { describe, expect, it } from 'vitest';
import type { Database } from '../db/client.js';
import * as schema from '../db/schema.js';
import { buildTestApp, makeClock, USER_ID } from '../test-helpers.js';
import { PostgresAuditStore } from './postgres.js';

async function database() {
  const db = drizzle(new PGlite(), { schema });
  await migrate(db, { migrationsFolder: 'drizzle' });
  return db;
}

describe('PostgresAuditStore', () => {
  it('stores a failed reveal with an unknown token as a row without a tenant', async () => {
    const db = await database();
    const audit = new PostgresAuditStore(db as unknown as Database);
    const { app } = await buildTestApp(makeClock(), audit);

    const res = await app.inject({
      method: 'GET',
      url: '/api/v2/wallet/reveal_card_details',
      headers: { authorization: 'Bearer not-a-real-token', 'x-user-id': USER_ID },
    });
    expect(res.statusCode).toBe(401);

    const rows = await db.select().from(schema.revealEvents);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tenantId: null,
      userId: null,
      presentedUserId: USER_ID,
      mandateId: null,
      cardId: null,
      event: 'reveal_failed',
      outcome: 'failure',
      reason: 'reveal_token_invalid',
    });
    await app.close();
  });
});
