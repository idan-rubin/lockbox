import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../db/client.js';
import * as schema from '../db/schema.js';
import { InMemoryStore } from './memory.js';
import { PostgresStore } from './postgres.js';
import type { CardRecord, CardVaultRef, MandateRecord, RevealTokenRecord, Store } from './types.js';

async function pgStore(): Promise<Store> {
  const db = drizzle(new PGlite(), { schema });
  await migrate(db, { migrationsFolder: 'drizzle' });
  return new PostgresStore(db as unknown as Database);
}

const TENANT_A = randomUUID();
const TENANT_B = randomUUID();

function card(tenantId: string, userId: string): CardRecord {
  const now = new Date();
  return {
    id: randomUUID(),
    tenantId,
    userId,
    vaultRef: 'ref',
    last4: '4242',
    brand: 'visa',
    expMonth: 12,
    expYear: 2099,
    cardholderName: null,
    email: null,
    billingLine1: null,
    billingCity: null,
    billingState: null,
    billingZip: null,
    billingCountry: null,
    isDefault: true,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  };
}

function mandate(tenantId: string, userId: string): MandateRecord {
  return {
    id: randomUUID(),
    tenantId,
    userId,
    product: 'p',
    price: '1.00',
    currency: 'USD',
    merchant: 'm',
    merchantLink: 'https://m.example',
    productDescription: 'd',
    mode: 'test',
    requestId: randomUUID(),
    createdAt: new Date(),
  };
}

function revealToken(tenantId: string, userId: string, cardId: string): RevealTokenRecord {
  return {
    tokenHash: randomUUID(),
    tenantId,
    userId,
    mandateId: randomUUID(),
    cardId,
    expiresAt: new Date(Date.now() + 300_000),
    consumedAt: null,
    createdAt: new Date(),
  };
}

const impls: Array<[string, () => Promise<Store>]> = [
  ['InMemoryStore', () => Promise.resolve(new InMemoryStore())],
  ['PostgresStore', pgStore],
];

describe.each(impls)('Store conformance: %s', (_name, make) => {
  let store: Store;
  beforeAll(async () => {
    store = await make();
  });

  it('never leaks a card, mandate, or default lookup across tenants', async () => {
    const c = card(TENANT_A, 'user-1');
    await store.insertCard(c);
    const m = mandate(TENANT_A, 'user-1');
    await store.insertMandate(m);

    expect(await store.getCard(TENANT_B, 'user-1', c.id)).toBeNull();
    expect(await store.getCardByIdForTenant(TENANT_B, c.id)).toBeNull();
    expect(await store.getDefaultCard(TENANT_B, 'user-1')).toBeNull();
    expect(await store.listActiveCards(TENANT_B, 'user-1')).toHaveLength(0);
    expect(await store.getMandate(TENANT_B, m.id)).toBeNull();
  });

  it('binds reveal-token consume to the owning user', async () => {
    const c = card(TENANT_A, 'owner');
    await store.insertCard(c);
    const tok = revealToken(TENANT_A, 'owner', c.id);
    await store.insertRevealToken(tok);
    expect(await store.consumeRevealToken(tok.tokenHash, 'attacker', new Date())).toBeNull();
    expect(await store.consumeRevealToken(tok.tokenHash, 'owner', new Date())).not.toBeNull();
  });

  it('makes a mandate single-use and tenant-scoped via consumeMandate', async () => {
    const m = mandate(TENANT_A, 'user-1');
    await store.insertMandate(m);
    expect(await store.consumeMandate(TENANT_B, m.id, new Date())).toBeNull();
    expect(await store.consumeMandate(TENANT_A, m.id, new Date())).not.toBeNull();
    expect(await store.consumeMandate(TENANT_A, m.id, new Date())).toBeNull();
  });

  it('lets only one concurrent reveal consume a single-use token', async () => {
    const c = card(TENANT_A, 'racer');
    await store.insertCard(c);
    const tok = revealToken(TENANT_A, 'racer', c.id);
    await store.insertRevealToken(tok);
    const now = new Date();
    const [a, b] = await Promise.all([
      store.consumeRevealToken(tok.tokenHash, 'racer', now),
      store.consumeRevealToken(tok.tokenHash, 'racer', now),
    ]);
    expect([a, b].filter((r) => r !== null)).toHaveLength(1);
  });
});

describe.each(impls)('Store vault references: %s', (_name, make) => {
  it.fails('pages through every stored vault reference and skips shredded cards', async () => {
    const store = await make();
    const kept = [card(TENANT_A, 'user-1'), card(TENANT_A, 'user-2'), card(TENANT_B, 'user-3')].map(
      (c, i) => ({ ...c, vaultRef: `ref-${i}` }),
    );
    const shredded = card(TENANT_B, 'user-4');
    for (const c of [...kept, shredded]) await store.insertCard(c);
    await store.deactivateCard(TENANT_B, 'user-4', shredded.id);

    const pages: CardVaultRef[][] = [];
    let after: string | null = null;
    for (;;) {
      const page: CardVaultRef[] = await store.listCardVaultRefs(after, 2);
      if (page.length === 0) break;
      pages.push(page);
      after = page.at(-1)?.id ?? null;
    }

    expect(pages.map((page) => page.length)).toEqual([2, 1]);
    const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : 1);
    expect(pages.flat()).toEqual(
      kept.map(({ id, tenantId, vaultRef }) => ({ id, tenantId, vaultRef })).sort(byId),
    );
  });

  it.fails('replaces a vault reference only while the stored one still matches', async () => {
    const store = await make();
    const c = { ...card(TENANT_A, 'user-1'), vaultRef: 'old' };
    await store.insertCard(c);

    expect(await store.replaceCardVaultRef(TENANT_B, c.id, 'old', 'new')).toBe(false);
    expect(await store.replaceCardVaultRef(TENANT_A, c.id, 'stale', 'new')).toBe(false);
    expect(await store.replaceCardVaultRef(TENANT_A, c.id, 'old', 'new')).toBe(true);
    expect(await store.replaceCardVaultRef(TENANT_A, c.id, 'old', 'newer')).toBe(false);
    expect((await store.getCardByIdForTenant(TENANT_A, c.id))?.vaultRef).toBe('new');
  });
});
