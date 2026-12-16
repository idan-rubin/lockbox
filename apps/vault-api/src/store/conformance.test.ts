import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../db/client.js';
import * as schema from '../db/schema.js';
import { InMemoryStore } from './memory.js';
import { PostgresStore } from './postgres.js';
import { insertTestCard } from './test-cards.js';
import { insertTestRevealToken } from './test-tokens.js';
import type {
  CardRecord,
  CardVaultRef,
  MandateRecord,
  NewApiKey,
  RevealTokenRecord,
  Store,
} from './types.js';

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
    metadataRef: null,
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
    keyId: randomUUID(),
    tenantId,
    userId,
    mandateId: randomUUID(),
    cardId,
    expiresAt: new Date(Date.now() + 300_000),
    consumedAt: null,
    createdAt: new Date(),
  };
}

function apiKey(tenantId: string, overrides: Partial<NewApiKey> = {}): NewApiKey {
  return {
    id: randomUUID(),
    tenantId,
    kind: 'secret',
    keyHash: `hash-${randomUUID()}`,
    mode: 'test',
    ...overrides,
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

  it('reserves the last slot once and counts deleted rows until the purge', async () => {
    const tenant = randomUUID();
    const other = randomUUID();
    await store.ensureTenant(tenant, 'one');
    await store.ensureTenant(other, 'two');
    const limits = { perUser: 1, perTenant: 2, rowsPerUser: 3, rowsPerTenant: 3 };
    const first = card(tenant, 'alice');
    expect(await store.reserveCard(first, limits)).toBe(true);
    expect(await store.reserveCard(card(tenant, 'alice'), limits)).toBe(false);
    expect(await store.listActiveCards(tenant, 'alice')).toEqual([]);
    const candidates = [card(tenant, 'bob'), card(tenant, 'carol')];
    const results = await Promise.all(candidates.map((c) => store.reserveCard(c, limits)));
    expect(results.filter(Boolean)).toHaveLength(1);
    const winner = candidates[results.indexOf(true)];
    if (!winner) throw new Error('Missing winning reservation');
    await store.insertCard(first);
    await store.insertCard(winner);
    expect(await store.reserveCard(card(tenant, 'dave'), limits)).toBe(false);
    expect(await store.reserveCard(card(other, 'alice'), limits)).toBe(true);

    await store.deactivateCard(tenant, 'alice', first.id);
    const replacement = card(tenant, 'alice');
    expect(await store.reserveCard(replacement, limits)).toBe(true);
    await store.insertCard(replacement);
    await store.deactivateCard(tenant, 'alice', replacement.id);
    expect(await store.reserveCard(card(tenant, 'alice'), limits)).toBe(false);
    expect(await store.purgeInactiveCards(new Date(Date.now() + 1000), 1)).toBe(1);
    expect(await store.reserveCard(card(tenant, 'alice'), limits)).toBe(true);
  });

  it('counts held and deleted rows per user without exhausting the tenant', async () => {
    const tenant = randomUUID();
    const limits = { perUser: 3, perTenant: 4, rowsPerUser: 2, rowsPerTenant: 4 };
    const deleted = card(tenant, 'alice');
    await insertTestCard(store, deleted);
    await store.deactivateCard(tenant, 'alice', deleted.id);
    expect(await store.reserveCard(card(tenant, 'alice'), limits)).toBe(true);
    expect(await store.reserveCard(card(tenant, 'alice'), limits)).toBe(false);
    expect(await store.reserveCard(card(tenant, 'bob'), limits)).toBe(true);
    await store.purgeInactiveCards(new Date(Date.now() + 1000), 10);
    expect(await store.reserveCard(card(tenant, 'alice'), limits)).toBe(true);
  });

  it('rejects a deleted default target and keeps the next saved card as default', async () => {
    const tenant = randomUUID();
    const old = card(tenant, 'alice');
    await insertTestCard(store, old);
    await store.deactivateCard(tenant, 'alice', old.id);
    expect(await store.setDefaultCard(tenant, 'alice', old.id)).toBe(false);
    const current = card(tenant, 'alice');
    await insertTestCard(store, current);
    expect(await store.setDefaultCard(tenant, 'alice', old.id)).toBe(false);
    expect((await store.getCard(tenant, 'alice', current.id))?.isDefault).toBe(true);
  });

  it('releases only an old reservation for the named tenant and queues one audit', async () => {
    const tenantId = randomUUID();
    const slot = card(tenantId, 'alice');
    await store.ensureTenant(tenantId, 'one');
    const limits = { perUser: 1, perTenant: 1, rowsPerUser: 1, rowsPerTenant: 1 };
    expect(await store.reserveCard(slot, limits)).toBe(true);
    const [held] = await store.listCardReservations(tenantId);
    if (!held) throw new Error('Missing reservation');
    expect(held.id).toBe(slot.id);
    expect(held.createdAt).toBeInstanceOf(Date);
    const change = { event: 'card_reservation_released', tenantId, cardId: slot.id } as const;
    const later = new Date(held.createdAt.getTime() + 16 * 60_000);
    const other = randomUUID();
    expect(await store.listCardReservations(other)).toEqual([]);
    expect((await store.applyAdminChange({ ...change, tenantId: other }, later)).changed).toBe(
      false,
    );
    expect((await store.applyAdminChange(change, held.createdAt)).changed).toBe(false);
    expect(await store.hasCardReservation(slot)).toBe(true);
    expect(await store.pendingAdminAudits(tenantId)).toEqual([]);
    const attempts = await Promise.all([
      store.applyAdminChange(change, later),
      store.applyAdminChange(change, later),
    ]);
    expect(attempts.filter((result) => result.changed)).toHaveLength(1);
    expect(await store.pendingAdminAudits(tenantId)).toMatchObject([
      { event: change.event, tenantId, reason: `card=${slot.id}` },
    ]);
    expect(await store.listCardReservations(tenantId)).toEqual([]);
    expect(await store.reserveCard(card(tenantId, 'alice'), limits)).toBe(true);
  });

  it('binds the slot to the card, tenant and user and consumes it only once', async () => {
    const c = card(randomUUID(), 'alice');
    const other = randomUUID();
    await store.ensureTenant(c.tenantId, 'one');
    await store.ensureTenant(other, 'two');
    const limits = { perUser: 1, perTenant: 1, rowsPerUser: 1, rowsPerTenant: 1 };
    expect(await store.reserveCard(c, limits)).toBe(true);
    expect(await store.hasCardReservation(c)).toBe(true);
    for (const change of [{ userId: 'bob' }, { tenantId: other }, { id: randomUUID() }]) {
      const wrong = { ...c, ...change };
      await store.releaseCardReservation(wrong);
      await expect(store.insertCard(wrong)).rejects.toThrow();
    }
    expect(await store.reserveCard(card(c.tenantId, 'bob'), limits)).toBe(false);
    await store.insertCard(c);
    expect(await store.hasCardReservation(c)).toBe(false);
    await expect(store.insertCard(c)).rejects.toThrow();
    expect(await store.listActiveCards(c.tenantId, 'alice')).toEqual([c]);
  });

  it('makes the first completed save the default even when another save started first', async () => {
    const tenant = randomUUID();
    await store.ensureTenant(tenant, 'one');
    const limits = { perUser: 2, perTenant: 2, rowsPerUser: 2, rowsPerTenant: 2 };
    const first = card(tenant, 'alice');
    const second = card(tenant, 'alice');
    expect(await store.reserveCard(first, limits)).toBe(true);
    expect(await store.reserveCard(second, limits)).toBe(true);
    await store.insertCard(second);
    await store.insertCard(first);
    const active = await store.listActiveCards(tenant, 'alice');
    expect(active.filter((c) => c.isDefault)).toEqual([second]);
  });

  it('never leaks a card, mandate, or default lookup across tenants', async () => {
    const c = card(TENANT_A, 'user-1');
    await insertTestCard(store, c);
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
    await insertTestCard(store, c);
    const tok = revealToken(TENANT_A, 'owner', c.id);
    await insertTestRevealToken(store, tok);
    expect(await store.consumeRevealToken(tok, 'attacker', () => new Date())).toBeNull();
    expect(await store.consumeRevealToken(tok, 'owner', () => new Date())).not.toBeNull();
  });

  it('serializes mint and redemption with revocation of the issuing key', async () => {
    const token = revealToken(randomUUID(), 'owner', randomUUID());
    await insertTestRevealToken(store, token);
    const now = () => token.createdAt;
    const revoke = { event: 'api_key_revoked', keyId: token.keyId, expireTokens: true } as const;
    expect(await store.applyAdminChange(revoke, now())).toMatchObject({ revealTokensEnded: 1 });
    expect((await store.getRevealToken(token.tokenHash))?.expiresAt).toEqual(now());
    const late = { ...token, tokenHash: randomUUID() };
    expect(await store.insertRevealToken(late, now)).toBe('revoked_api_key');
    expect(await store.getRevealToken(late.tokenHash)).toBeNull();

    const other = apiKey(token.tenantId);
    await store.insertApiKey(other);
    const active = { ...late, keyId: other.id };
    expect(await store.insertRevealToken(active, now)).toBe('inserted');
    // Even a revocation without a sweep invalidates an otherwise unexpired token.
    await store.revokeApiKey(other.id, now());
    expect(await store.consumeRevealToken(active, active.userId, now)).toBeNull();
    expect((await store.getRevealToken(active.tokenHash))?.consumedAt).toBeNull();
  });

  it('checks secret key ownership and expiry at the token write', async () => {
    const token = revealToken(randomUUID(), 'owner', randomUUID());
    await insertTestRevealToken(store, token);
    const late = { ...token, tokenHash: randomUUID() };
    const now = () => token.createdAt;
    for (const key of [apiKey(randomUUID()), apiKey(token.tenantId, { kind: 'public' })]) {
      await store.insertApiKey(key);
      expect(await store.insertRevealToken({ ...late, keyId: key.id }, now)).toBe(
        'invalid_api_key',
      );
    }
    const replacement = apiKey(token.tenantId);
    await store.insertApiKey(replacement);
    const changed = { ...token, keyId: replacement.id };
    expect(await store.consumeRevealToken(changed, token.userId, now)).toBeNull();

    const expiry = new Date(token.createdAt.getTime() + 1000);
    await store.setApiKeyExpiry(token.keyId, expiry);
    expect(await store.insertRevealToken(late, () => expiry)).toBe('expired_api_key');
    expect(await store.consumeRevealToken(token, token.userId, () => expiry)).toBeNull();
    expect((await store.getRevealToken(token.tokenHash))?.consumedAt).toBeNull();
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
    await insertTestCard(store, c);
    const tok = revealToken(TENANT_A, 'racer', c.id);
    await insertTestRevealToken(store, tok);
    const now = new Date();
    const [a, b] = await Promise.all([
      store.consumeRevealToken(tok, 'racer', () => now),
      store.consumeRevealToken(tok, 'racer', () => now),
    ]);
    expect([a, b].filter((r) => r !== null)).toHaveLength(1);
  });
});

describe.each(impls)('Store reveal tokens of one tenant: %s', (_name, make) => {
  const T0 = new Date('2030-01-01T00:00:00.000Z');
  const secondsAfter = (seconds: number) => new Date(T0.getTime() + seconds * 1000);
  const tokenUntil = (tenantId: string, seconds: number): RevealTokenRecord => ({
    ...revealToken(tenantId, 'user-1', randomUUID()),
    expiresAt: secondsAfter(seconds),
    createdAt: T0,
  });

  it('ends the open reveal tokens of a tenant and answers how many it ended', async () => {
    const store = await make();
    const tenantId = randomUUID();
    const open = [tokenUntil(tenantId, 300), tokenUntil(tenantId, 3600)];
    for (const token of open) await insertTestRevealToken(store, token);

    expect(await store.expireRevealTokens(tenantId, secondsAfter(60))).toBe(2);
    for (const token of open) {
      expect(await store.getRevealToken(token.tokenHash)).toEqual({
        ...token,
        expiresAt: secondsAfter(60),
      });
      expect(await store.consumeRevealToken(token, 'user-1', () => secondsAfter(60))).toBeNull();
    }
    expect(await store.expireRevealTokens(tenantId, secondsAfter(60))).toBe(0);
  });

  it('leaves consumed tokens, expired tokens and the tokens of another tenant as they were', async () => {
    const store = await make();
    const tenantId = randomUUID();
    const open = tokenUntil(tenantId, 300);
    const consumed = tokenUntil(tenantId, 300);
    const expired = tokenUntil(tenantId, 30);
    const endingNow = tokenUntil(tenantId, 60);
    const elsewhere = tokenUntil(randomUUID(), 300);
    for (const token of [open, consumed, expired, endingNow, elsewhere]) {
      await insertTestRevealToken(store, token);
    }
    expect(
      await store.consumeRevealToken(consumed, 'user-1', () => secondsAfter(10)),
    ).not.toBeNull();

    expect(await store.expireRevealTokens(tenantId, secondsAfter(60))).toBe(1);

    expect((await store.getRevealToken(open.tokenHash))?.expiresAt).toEqual(secondsAfter(60));
    expect(await store.getRevealToken(consumed.tokenHash)).toEqual({
      ...consumed,
      consumedAt: secondsAfter(10),
    });
    expect(await store.getRevealToken(expired.tokenHash)).toEqual(expired);
    expect(await store.getRevealToken(endingNow.tokenHash)).toEqual(endingNow);
    expect(await store.getRevealToken(elsewhere.tokenHash)).toEqual(elsewhere);
    expect(
      await store.consumeRevealToken(elsewhere, 'user-1', () => secondsAfter(60)),
    ).not.toBeNull();
  });
});

describe.each(impls)('Store vault references: %s', (_name, make) => {
  it('pages through every stored vault reference and skips deleted cards', async () => {
    const store = await make();
    const kept = [card(TENANT_A, 'user-1'), card(TENANT_A, 'user-2'), card(TENANT_B, 'user-3')].map(
      (c, i) => ({ ...c, vaultRef: `ref-${i}` }),
    );
    const deleted = card(TENANT_B, 'user-4');
    for (const c of [...kept, deleted]) await insertTestCard(store, c);
    await store.deactivateCard(TENANT_B, 'user-4', deleted.id);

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
      kept
        .map(({ id, tenantId, vaultRef, metadataRef }) => ({ id, tenantId, vaultRef, metadataRef }))
        .sort(byId),
    );
  });

  it('replaces a vault reference only while the stored one still matches', async () => {
    const store = await make();
    const c = { ...card(TENANT_A, 'user-1'), vaultRef: 'old', metadataRef: 'details' };
    await insertTestCard(store, c);

    expect(await store.replaceCardVaultRef(TENANT_B, c.id, 'old', 'new')).toBe(false);
    expect(await store.replaceCardVaultRef(TENANT_A, c.id, 'stale', 'new')).toBe(false);
    expect(await store.replaceCardVaultRef(TENANT_A, c.id, 'old', 'new')).toBe(true);
    expect(await store.replaceCardVaultRef(TENANT_A, c.id, 'old', 'newer')).toBe(false);
    expect(await store.replaceCardVaultRef(TENANT_A, c.id, 'new', 'next', 'metadataRef')).toBe(
      false,
    );
    expect(await store.replaceCardVaultRef(TENANT_A, c.id, 'details', 'next', 'metadataRef')).toBe(
      true,
    );
    expect(await store.getCardByIdForTenant(TENANT_A, c.id)).toMatchObject({
      vaultRef: 'new',
      metadataRef: 'next',
    });
  });
});

describe.each(impls)('Store API keys and tenants: %s', (_name, make) => {
  const T0 = new Date('2030-01-01T00:00:00.000Z');
  const hoursAfter = (hours: number) => new Date(T0.getTime() + hours * 3_600_000);

  it('finds a key by its hash and by its id, with its dates, ranges and tenant status', async () => {
    const store = await make();
    const tenantId = randomUUID();
    const key = apiKey(tenantId, {
      createdAt: T0,
      expiresAt: hoursAfter(24),
      allowedCidrs: ['203.0.113.0/24', '2001:db8::/32'],
    });
    await store.insertApiKey(key);

    const expected = {
      id: key.id,
      tenantId,
      kind: 'secret',
      keyHash: key.keyHash,
      mode: 'test',
      createdAt: T0,
      revokedAt: null,
      expiresAt: hoursAfter(24),
      allowedCidrs: ['203.0.113.0/24', '2001:db8::/32'],
      tenantStatus: 'active',
    };
    expect(await store.findApiKeyByHash(key.keyHash)).toEqual(expected);
    expect(await store.findApiKeyById(key.id)).toEqual(expected);
    expect(await store.findApiKeyByHash('no-such-hash')).toBeNull();
    expect(await store.findApiKeyById(randomUUID())).toBeNull();
  });

  it('gives a key that was inserted without an expiry or ranges neither of them', async () => {
    const store = await make();
    const key = apiKey(randomUUID());
    await store.insertApiKey(key);
    const found = await store.findApiKeyById(key.id);
    expect(found).toMatchObject({ revokedAt: null, expiresAt: null, allowedCidrs: null });
    expect(found?.createdAt).toBeInstanceOf(Date);
  });

  it('keeps an empty list of ranges as a list that allows no address', async () => {
    const store = await make();
    const key = apiKey(randomUUID(), { allowedCidrs: [] });
    await store.insertApiKey(key);
    expect((await store.findApiKeyById(key.id))?.allowedCidrs).toEqual([]);
  });

  it('leaves the tenant of an inserted key with an active row and keeps an existing row', async () => {
    const store = await make();
    const tenantId = randomUUID();
    expect(await store.getTenantStatus(tenantId)).toBeNull();
    await store.insertApiKey(apiKey(tenantId));
    expect(await store.getTenantStatus(tenantId)).toBe('active');

    await store.setTenantStatus(tenantId, 'suspended');
    const later = apiKey(tenantId);
    await store.insertApiKey(later);
    expect(await store.getTenantStatus(tenantId)).toBe('suspended');
    expect((await store.findApiKeyById(later.id))?.tenantStatus).toBe('suspended');
  });

  it('refuses a second key with a stored hash or a stored id and keeps the first', async () => {
    const store = await make();
    const first = apiKey(randomUUID(), { createdAt: T0 });
    await store.insertApiKey(first);
    await store.revokeApiKey(first.id, hoursAfter(1));

    const sameHash = apiKey(randomUUID(), { keyHash: first.keyHash });
    await expect(store.insertApiKey(sameHash)).rejects.toThrow();
    const sameId = apiKey(randomUUID(), { id: first.id });
    await expect(store.insertApiKey(sameId)).rejects.toThrow();

    const kept = await store.findApiKeyByHash(first.keyHash);
    expect(kept).toMatchObject({
      id: first.id,
      tenantId: first.tenantId,
      revokedAt: hoursAfter(1),
    });
    expect(await store.findApiKeyById(sameHash.id)).toBeNull();
    expect(await store.findApiKeyByHash(sameId.keyHash)).toBeNull();
    // A refused key leaves its tenant without a row.
    expect(await store.getTenantStatus(sameHash.tenantId)).toBeNull();
    expect(await store.getTenantStatus(sameId.tenantId)).toBeNull();
  });

  it('lists the keys of one tenant, oldest first', async () => {
    const store = await make();
    const tenantId = randomUUID();
    const second = apiKey(tenantId, { createdAt: hoursAfter(2), kind: 'public' });
    const first = apiKey(tenantId, { createdAt: hoursAfter(1) });
    const third = apiKey(tenantId, { createdAt: hoursAfter(3) });
    const elsewhere = apiKey(randomUUID(), { createdAt: T0 });
    for (const key of [second, first, third, elsewhere]) await store.insertApiKey(key);

    const listed = await store.listApiKeys(tenantId);
    expect(listed.map((key) => key.id)).toEqual([first.id, second.id, third.id]);
    expect(listed.map((key) => key.kind)).toEqual(['secret', 'public', 'secret']);
    expect(await store.listApiKeys(randomUUID())).toEqual([]);
  });

  it('revokes a key once, keeps the first date and still finds the key by its hash', async () => {
    const store = await make();
    const key = apiKey(randomUUID());
    await store.insertApiKey(key);

    expect(await store.revokeApiKey(randomUUID(), hoursAfter(1))).toBe(false);
    expect(await store.revokeApiKey(key.id, hoursAfter(1))).toBe(true);
    expect(await store.revokeApiKey(key.id, hoursAfter(5))).toBe(false);

    expect((await store.findApiKeyByHash(key.keyHash))?.revokedAt).toEqual(hoursAfter(1));
    expect((await store.findApiKeyById(key.id))?.revokedAt).toEqual(hoursAfter(1));
    expect((await store.listApiKeys(key.tenantId))[0]?.revokedAt).toEqual(hoursAfter(1));
  });

  it('sets the expiry of a key and never moves an existing expiry later', async () => {
    const store = await make();
    const key = apiKey(randomUUID());
    await store.insertApiKey(key);
    const expiry = async () => (await store.findApiKeyById(key.id))?.expiresAt;

    expect(await store.setApiKeyExpiry(randomUUID(), hoursAfter(24))).toBe(false);
    expect(await store.setApiKeyExpiry(key.id, hoursAfter(24))).toBe(true);
    expect(await expiry()).toEqual(hoursAfter(24));
    expect(await store.setApiKeyExpiry(key.id, hoursAfter(48))).toBe(false);
    expect(await expiry()).toEqual(hoursAfter(24));
    expect(await store.setApiKeyExpiry(key.id, hoursAfter(1))).toBe(true);
    expect(await expiry()).toEqual(hoursAfter(1));
  });

  it('creates a tenant row when it is missing and never changes an existing one', async () => {
    const store = await make();
    const tenantId = randomUUID();
    await store.ensureTenant(tenantId, 'first name');
    expect(await store.getTenantStatus(tenantId)).toBe('active');

    expect(await store.setTenantStatus(tenantId, 'suspended')).toBe(true);
    await store.ensureTenant(tenantId, 'second name');
    expect(await store.getTenantStatus(tenantId)).toBe('suspended');
  });

  it('changes the status of a tenant only when the tenant has a row', async () => {
    const store = await make();
    const tenantId = randomUUID();
    expect(await store.setTenantStatus(tenantId, 'suspended')).toBe(false);
    expect(await store.getTenantStatus(tenantId)).toBeNull();

    await store.ensureTenant(tenantId, 'a tenant');
    expect(await store.setTenantStatus(tenantId, 'suspended')).toBe(true);
    expect(await store.getTenantStatus(tenantId)).toBe('suspended');
    expect(await store.setTenantStatus(tenantId, 'active')).toBe(true);
    expect(await store.getTenantStatus(tenantId)).toBe('active');
  });
});
