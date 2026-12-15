import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../db/client.js';
import * as schema from '../db/schema.js';
import { PostgresStore } from './postgres.js';
import { insertTestCard } from './test-cards.js';
import { insertTestRevealToken } from './test-tokens.js';
import type { CardRecord, MandateRecord, RevealTokenRecord } from './types.js';

let store: PostgresStore;
let db: PgliteDatabase<typeof schema>;
const tenantId = randomUUID();

beforeAll(async () => {
  const client = new PGlite();
  db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder: 'drizzle' });
  store = new PostgresStore(db as unknown as Database);
});

function makeCard(overrides: Partial<CardRecord> = {}): CardRecord {
  const now = new Date();
  return {
    id: randomUUID(),
    tenantId,
    userId: 'user-1',
    vaultRef: 'vault-ref',
    last4: '4242',
    brand: 'visa',
    expMonth: 12,
    expYear: 2030,
    cardholderName: 'Jane Doe',
    email: null,
    billingLine1: null,
    billingCity: null,
    billingState: null,
    billingZip: '94105',
    billingCountry: null,
    isDefault: false,
    isActive: true,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('PostgresStore', () => {
  it('repairs inactive defaults during migration and prevents new ones', async () => {
    const client = new PGlite();
    try {
      const before = drizzle(client, { schema });
      await client.exec(await readFile('drizzle/0000_init.sql', 'utf8'));
      const stale = makeCard({ isActive: false, isDefault: true });
      await before.insert(schema.cards).values(stale);
      await client.exec(await readFile('drizzle/0002_active_card_defaults.sql', 'utf8'));
      const [row] = await before.select().from(schema.cards);
      expect(row?.isDefault).toBe(false);
      await expect(before.update(schema.cards).set({ isDefault: true })).rejects.toMatchObject({
        cause: { constraint: 'cards_default_active' },
      });
    } finally {
      await client.close();
    }
  });

  it('round-trips an API key (tenant from the key)', async () => {
    await store.insertApiKey({
      id: randomUUID(),
      tenantId,
      kind: 'public',
      keyHash: 'hash-public',
      mode: 'test',
    });
    const found = await store.findApiKeyByHash('hash-public');
    expect(found?.kind).toBe('public');
    expect(found?.tenantId).toBe(tenantId);
  });

  it('stores the ranges of a key as one comma separated value and reads a hand-written one', async () => {
    const id = randomUUID();
    const ranges = ['203.0.113.0/24', '2001:db8::/32'];
    await store.insertApiKey({
      id,
      tenantId,
      kind: 'secret',
      keyHash: 'hash-with-ranges',
      mode: 'test',
      allowedCidrs: ranges,
    });
    const stored = () => db.select().from(schema.apiKeys).where(eq(schema.apiKeys.id, id));
    expect((await stored())[0]?.allowedCidrs).toBe('203.0.113.0/24,2001:db8::/32');

    await db
      .update(schema.apiKeys)
      .set({ allowedCidrs: ' 203.0.113.0/24 , ,2001:db8::/32' })
      .where(eq(schema.apiKeys.id, id));
    expect((await store.findApiKeyById(id))?.allowedCidrs).toEqual(ranges);
  });

  it('stores the name of a new tenant and keeps the name of an existing one', async () => {
    const id = randomUUID();
    const named = () => db.select().from(schema.tenants).where(eq(schema.tenants.id, id));
    await store.ensureTenant(id, 'first name');
    expect(await named()).toMatchObject([{ id, name: 'first name', status: 'active' }]);
    await store.ensureTenant(id, 'second name');
    expect(await named()).toMatchObject([{ id, name: 'first name', status: 'active' }]);
  });

  it('reads a tenant status it does not know as suspended, never as active', async () => {
    const id = randomUUID();
    const keyId = randomUUID();
    await store.insertApiKey({
      id: keyId,
      tenantId: id,
      kind: 'secret',
      keyHash: 'hash-of-a-closed-tenant',
      mode: 'test',
    });
    await db.update(schema.tenants).set({ status: 'closed' }).where(eq(schema.tenants.id, id));
    expect(await store.getTenantStatus(id)).toBe('suspended');
    expect((await store.findApiKeyById(keyId))?.tenantStatus).toBe('suspended');
    expect((await store.findApiKeyByHash('hash-of-a-closed-tenant'))?.tenantStatus).toBe(
      'suspended',
    );
  });

  it('inserts, lists, and resolves the default card', async () => {
    const card = makeCard({ isDefault: true });
    await insertTestCard(store, card);
    await store.setDefaultCard(tenantId, 'user-1', card.id);
    const list = await store.listActiveCards(tenantId, 'user-1');
    expect(list.some((c) => c.id === card.id)).toBe(true);
    const def = await store.getDefaultCard(tenantId, 'user-1');
    expect(def?.id).toBe(card.id);
  });

  it('deactivates a card, clears its stored record, and refuses a second deactivation', async () => {
    const card = makeCard({ vaultRef: 'envelope-bundle' });
    await insertTestCard(store, card);
    expect(await store.deactivateCard(tenantId, 'user-1', card.id)).toBe(true);
    expect(await store.getCard(tenantId, 'user-1', card.id)).toBeNull();
    // The stored vault reference (which carries the wrapped DEK) must be cleared on delete.
    const rows = await db.select().from(schema.cards).where(eq(schema.cards.id, card.id));
    expect(rows[0]?.isActive).toBe(false);
    expect(rows[0]?.vaultRef).toBe('');
    expect(await store.deactivateCard(tenantId, 'user-1', card.id)).toBe(false);
  });

  it('round-trips a mandate preserving numeric precision', async () => {
    const mandate: MandateRecord = {
      id: randomUUID(),
      tenantId,
      userId: 'user-1',
      product: 'Donation',
      price: '50.00',
      currency: 'USD',
      merchant: 'example.org',
      merchantLink: 'https://example.org',
      productDescription: 'Monthly donation',
      mode: 'test',
      requestId: randomUUID(),
      createdAt: new Date(),
    };
    await store.insertMandate(mandate);
    const found = await store.getMandate(tenantId, mandate.id);
    expect(found?.product).toBe('Donation');
    expect(found?.price).toBe('50.00');
  });

  it('marks a reveal token consumed (single-use)', async () => {
    const card = makeCard();
    await insertTestCard(store, card);
    const token: RevealTokenRecord = {
      tokenHash: 'tok-1',
      keyId: randomUUID(),
      tenantId,
      userId: 'user-1',
      mandateId: randomUUID(),
      cardId: card.id,
      expiresAt: new Date(Date.now() + 300_000),
      consumedAt: null,
      createdAt: new Date(),
    };
    await insertTestRevealToken(store, token);
    // A token that wins the race protects its mandate even from a stale delete query.
    await expect(
      db.delete(schema.mandates).where(eq(schema.mandates.id, token.mandateId)),
    ).rejects.toMatchObject({ cause: { code: '23503' } });
    // An unrelated insert error must not be mistaken for a mandate that disappeared.
    await expect(store.insertRevealToken(token, () => new Date())).rejects.toMatchObject({
      cause: { code: '23505' },
    });
    expect((await store.getRevealToken('tok-1'))?.consumedAt).toBeNull();
    expect(await store.consumeRevealToken(token, 'user-1', () => new Date())).not.toBeNull();
    // Single-use: a second consume returns null.
    expect(await store.consumeRevealToken(token, 'user-1', () => new Date())).toBeNull();
    expect((await store.getRevealToken('tok-1'))?.consumedAt).not.toBeNull();
  });
});
