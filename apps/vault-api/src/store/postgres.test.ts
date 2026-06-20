import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../db/client.js';
import * as schema from '../db/schema.js';
import { PostgresStore } from './postgres.js';
import type { CardRecord, MandateRecord, RevealTokenRecord } from './types.js';

let store: PostgresStore;
const tenantId = randomUUID();

beforeAll(async () => {
  const client = new PGlite();
  const db = drizzle(client, { schema });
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

  it('inserts, lists, and resolves the default card', async () => {
    const card = makeCard({ isDefault: true });
    await store.insertCard(card);
    await store.setDefaultCard(tenantId, 'user-1', card.id);
    const list = await store.listActiveCards(tenantId, 'user-1');
    expect(list.some((c) => c.id === card.id)).toBe(true);
    const def = await store.getDefaultCard(tenantId, 'user-1');
    expect(def?.id).toBe(card.id);
  });

  it('deactivates a card and refuses a second deactivation', async () => {
    const card = makeCard();
    await store.insertCard(card);
    expect(await store.deactivateCard(tenantId, 'user-1', card.id)).toBe(true);
    expect(await store.getCard(tenantId, 'user-1', card.id)).toBeNull();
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
      merchant: 'tovli.ai',
      merchantLink: 'https://tovli.ai',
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
    await store.insertCard(card);
    const token: RevealTokenRecord = {
      tokenHash: 'tok-1',
      tenantId,
      userId: 'user-1',
      mandateId: randomUUID(),
      cardId: card.id,
      expiresAt: new Date(Date.now() + 300_000),
      consumedAt: null,
      createdAt: new Date(),
    };
    await store.insertRevealToken(token);
    expect((await store.getRevealToken('tok-1'))?.consumedAt).toBeNull();
    expect(await store.consumeRevealToken('tok-1', 'user-1', new Date())).not.toBeNull();
    // Single-use: a second consume returns null.
    expect(await store.consumeRevealToken('tok-1', 'user-1', new Date())).toBeNull();
    expect((await store.getRevealToken('tok-1'))?.consumedAt).not.toBeNull();
  });
});
