import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { describe, expect, it } from 'vitest';
import type { Database } from '../db/client.js';
import * as schema from '../db/schema.js';
import { InMemoryStore } from './memory.js';
import { PostgresStore } from './postgres.js';
import { cardRecord, insertTestCard } from './test-cards.js';
import { insertTestRevealToken, saveTestRevealToken } from './test-tokens.js';
import type { CardRecord, MandateRecord, RevealTokenRecord, Store } from './types.js';

interface Harness {
  store: Store;
  /** A card's stored row, deleted or not. The store itself hands out active cards only. */
  cardRow: (id: string) => Promise<CardRecord | null>;
}

async function postgres(): Promise<Harness> {
  const db = drizzle(new PGlite(), { schema });
  await migrate(db, { migrationsFolder: 'drizzle' });
  return {
    store: new PostgresStore(db as unknown as Database),
    cardRow: async (id) =>
      (await db.select().from(schema.cards).where(eq(schema.cards.id, id)))[0] ?? null,
  };
}

function memory(): Promise<Harness> {
  const store = new InMemoryStore();
  const rows = (store as unknown as { cards: Map<string, CardRecord> }).cards;
  return Promise.resolve({ store, cardRow: (id) => Promise.resolve(rows.get(id) ?? null) });
}

const TENANT = randomUUID();
const CUTOFF = new Date('2030-03-01T00:00:00.000Z');
const DAY_MS = 86_400_000;

function daysAfterCutoff(days: number): Date {
  return new Date(CUTOFF.getTime() + days * DAY_MS);
}

function mandate(overrides: Partial<MandateRecord> = {}): MandateRecord {
  return {
    id: randomUUID(),
    tenantId: TENANT,
    userId: 'user-1',
    cardId: null,
    product: 'p',
    price: '1.00',
    currency: 'USD',
    merchant: 'm',
    merchantLink: 'https://m.example',
    productDescription: 'd',
    mode: 'test',
    requestId: randomUUID(),
    createdAt: daysAfterCutoff(-10),
    ...overrides,
  };
}

function revealToken(overrides: Partial<RevealTokenRecord> = {}): RevealTokenRecord {
  return {
    tokenHash: randomUUID(),
    keyId: randomUUID(),
    tenantId: TENANT,
    userId: 'user-1',
    mandateId: randomUUID(),
    cardId: randomUUID(),
    expiresAt: daysAfterCutoff(-10),
    consumedAt: null,
    createdAt: daysAfterCutoff(-11),
    ...overrides,
  };
}

/** A card as `deactivateCard` leaves it, last updated `days` after the cutoff. */
function deletedCard(days: number): CardRecord {
  return cardRecord({
    tenantId: TENANT,
    vaultRef: '',
    last4: '',
    expMonth: 0,
    expYear: 0,
    isActive: false,
    updatedAt: daysAfterCutoff(days),
  });
}

const impls: Array<[string, () => Promise<Harness>]> = [
  ['InMemoryStore', memory],
  ['PostgresStore', postgres],
];

describe.each(impls)('Store data lifecycle: %s', (_name, make) => {
  it('clears the personal data of a deleted card and keeps the row', async () => {
    const { store, cardRow } = await make();
    const card = cardRecord({
      tenantId: TENANT,
      vaultRef: 'vault-ref',
      metadataRef: 'metadata-ref',
      isDefault: true,
    });
    const other = cardRecord({ tenantId: TENANT, metadataRef: 'other-ref' });
    await insertTestCard(store, card);
    await insertTestCard(store, other);

    expect(await store.deactivateCard(TENANT, card.userId, card.id)).toBe(true);

    expect(await store.getCard(TENANT, card.userId, card.id)).toBeNull();
    const row = await cardRow(card.id);
    expect(row).toMatchObject({
      id: card.id,
      tenantId: TENANT,
      userId: card.userId,
      brand: 'visa',
      isActive: false,
      isDefault: false,
      vaultRef: '',
      last4: '',
      expMonth: 0,
      expYear: 0,
      metadataRef: null,
    });
    expect(row?.createdAt.getTime()).toBe(card.createdAt.getTime());
    expect(await cardRow(other.id)).toMatchObject({
      isActive: true,
      last4: '4242',
      expMonth: 12,
      metadataRef: 'other-ref',
    });
  });

  it('keeps a pending remote delete through retention until the exact reference is cleared', async () => {
    const { store } = await make();
    const card = cardRecord({ tenantId: TENANT, metadataRef: 'external-ref' });
    await insertTestCard(store, card);
    await store.deactivateCard(TENANT, card.userId, card.id, 'external-ref');
    const pending = { tenantId: TENANT, id: card.id, metadataRef: 'external-ref' };
    expect(await store.listActiveCards(TENANT, card.userId)).toEqual([]);
    await store.completeMetadataDelete({ ...pending, tenantId: randomUUID() });
    await store.completeMetadataDelete({ ...pending, metadataRef: 'stale-ref' });
    const future = new Date(Date.now() + 86_400_000);
    expect(await store.purgeInactiveCards(future, 10)).toBe(0);
    expect(await store.pendingMetadataDeletes(null, 10)).toEqual([pending]);
    await store.completeMetadataDelete(pending);
    expect(await store.pendingMetadataDeletes(null, 10)).toEqual([]);
    expect(await store.purgeInactiveCards(future, 10)).toBe(1);
  });

  it('purges reveal tokens that expired before the cutoff, the oldest first', async () => {
    const { store } = await make();
    const expired = [-3, -1, -2].map((days) => revealToken({ expiresAt: daysAfterCutoff(days) }));
    const [oldest, youngest, middle] = expired;
    const atCutoff = revealToken({ expiresAt: CUTOFF });
    const later = revealToken({ expiresAt: daysAfterCutoff(1), consumedAt: daysAfterCutoff(1) });
    for (const token of [...expired, atCutoff, later]) await insertTestRevealToken(store, token);
    const stored = async (token: RevealTokenRecord | undefined) =>
      (await store.getRevealToken(token?.tokenHash ?? '')) !== null;

    expect(await store.purgeRevealTokens(CUTOFF, 2)).toBe(2);
    expect([await stored(oldest), await stored(middle), await stored(youngest)]).toEqual([
      false,
      false,
      true,
    ]);
    expect(await store.purgeRevealTokens(CUTOFF, 2)).toBe(1);
    expect(await store.purgeRevealTokens(CUTOFF, 2)).toBe(0);
    expect([await stored(youngest), await stored(atCutoff), await stored(later)]).toEqual([
      false,
      true,
      true,
    ]);
  });

  it('refuses to save a token if retention deleted its mandate after the lookup', async () => {
    const { store } = await make();
    const old = mandate();
    const token = revealToken({ mandateId: old.id, expiresAt: daysAfterCutoff(1) });
    await store.insertMandate(old);
    expect(await store.getMandate(TENANT, old.id)).not.toBeNull();
    expect(await store.purgeMandates(CUTOFF, 1)).toBe(1);

    expect(await saveTestRevealToken(store, token)).toBe('mandate_not_found');
    expect(await store.getRevealToken(token.tokenHash)).toBeNull();
  });

  it('purges mandates created before the cutoff unless a reveal token still names them', async () => {
    const { store } = await make();
    const oldest = mandate({ createdAt: daysAfterCutoff(-3), consumedAt: daysAfterCutoff(-3) });
    const old = mandate({ createdAt: daysAfterCutoff(-2) });
    const named = mandate({ createdAt: daysAfterCutoff(-4) });
    const atCutoff = mandate({ createdAt: CUTOFF });
    for (const m of [old, oldest, named, atCutoff]) await store.insertMandate(m);
    await saveTestRevealToken(
      store,
      revealToken({ mandateId: named.id, expiresAt: daysAfterCutoff(1) }),
    );
    const stored = async (m: MandateRecord) => (await store.getMandate(TENANT, m.id)) !== null;

    expect(await store.purgeMandates(CUTOFF, 1)).toBe(1);
    expect([await stored(oldest), await stored(old)]).toEqual([false, true]);
    expect(await store.purgeMandates(CUTOFF, 5)).toBe(1);
    expect(await store.purgeMandates(CUTOFF, 5)).toBe(0);
    expect([await stored(old), await stored(named), await stored(atCutoff)]).toEqual([
      false,
      true,
      true,
    ]);

    // Once its token is gone the mandate goes too.
    expect(await store.purgeRevealTokens(daysAfterCutoff(2), 5)).toBe(1);
    expect(await store.purgeMandates(CUTOFF, 5)).toBe(1);
    expect(await stored(named)).toBe(false);
  });

  it('purges deleted cards last updated before the cutoff, the oldest first', async () => {
    const { store, cardRow } = await make();
    const [oldest, youngest, middle] = [-3, -1, -2].map(deletedCard);
    const atCutoff = deletedCard(0);
    for (const card of [oldest, youngest, middle, atCutoff]) {
      if (card) await insertTestCard(store, card);
    }
    const stored = async (card: CardRecord | undefined) => (await cardRow(card?.id ?? '')) !== null;

    expect(await store.purgeInactiveCards(CUTOFF, 2)).toBe(2);
    expect([await stored(oldest), await stored(middle), await stored(youngest)]).toEqual([
      false,
      false,
      true,
    ]);
    expect(await store.purgeInactiveCards(CUTOFF, 2)).toBe(1);
    expect(await store.purgeInactiveCards(CUTOFF, 2)).toBe(0);
    expect(await stored(atCutoff)).toBe(true);
  });

  it('never purges an active card, however old', async () => {
    const { store, cardRow } = await make();
    const active = cardRecord({
      tenantId: TENANT,
      metadataRef: 'metadata-ref',
      createdAt: daysAfterCutoff(-400),
      updatedAt: daysAfterCutoff(-400),
    });
    await insertTestCard(store, active);

    expect(await store.purgeInactiveCards(CUTOFF, 5)).toBe(0);
    expect(await cardRow(active.id)).toMatchObject({
      isActive: true,
      metadataRef: 'metadata-ref',
    });
  });

  it('keeps a deleted card while a mandate or a reveal token still names it', async () => {
    const { store, cardRow } = await make();
    const inMandate = deletedCard(-5);
    const inToken = deletedCard(-5);
    await insertTestCard(store, inMandate);
    await insertTestCard(store, inToken);
    await store.insertMandate(mandate({ cardId: inMandate.id, createdAt: daysAfterCutoff(1) }));
    await insertTestRevealToken(
      store,
      revealToken({ cardId: inToken.id, expiresAt: daysAfterCutoff(1) }),
    );

    expect(await store.purgeInactiveCards(CUTOFF, 5)).toBe(0);
    expect(await cardRow(inMandate.id)).not.toBeNull();
    expect(await cardRow(inToken.id)).not.toBeNull();

    // With the token and both mandates purged, nothing names the cards any more.
    const later = daysAfterCutoff(2);
    expect(await store.purgeRevealTokens(later, 5)).toBe(1);
    expect(await store.purgeMandates(later, 5)).toBe(2);
    expect(await store.purgeInactiveCards(CUTOFF, 5)).toBe(2);
  });
});
