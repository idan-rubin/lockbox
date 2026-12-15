import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { type Kms, LocalKms } from '../crypto/kms.js';
import { InMemoryStore } from '../store/memory.js';
import { cardRecord, insertTestCard } from '../store/test-cards.js';
import { panAad } from './aad.js';
import { EnvelopeVaultProvider } from './envelope.js';
import { assertCardKeysConfigured } from './key-check.js';
import type { VaultProvider } from './provider.js';

const TENANT = randomUUID();
const PAGE_SIZE = 500;
const oldKms = new LocalKms('old', 'old-secret');
const newKms = new LocalKms('new', 'new-secret');
const before = new EnvelopeVaultProvider(oldKms);
const current = new EnvelopeVaultProvider(newKms);
const withPrevious = new EnvelopeVaultProvider(newKms, [oldKms]);

type Field = 'c' | 'w' | 'k' | 't';

function bundle(vaultRef: string): Partial<Record<Field, string>> {
  return JSON.parse(Buffer.from(vaultRef, 'base64url').toString('utf8')) as Partial<
    Record<Field, string>
  >;
}

function reference(fields: Partial<Record<Field, string>>): string {
  return Buffer.from(JSON.stringify(fields), 'utf8').toString('base64url');
}

function damage(vaultRef: string, field: 'c' | 'w'): string {
  const damaged = bundle(vaultRef);
  const bytes = Buffer.from(damaged[field] ?? '', 'base64');
  bytes[0] = (bytes[0] ?? 0) ^ 0xff;
  return reference({ ...damaged, [field]: bytes.toString('base64') });
}

/** The reference with a tag of another size than this vault writes. */
function shortTag(vaultRef: string): string {
  return reference({ ...bundle(vaultRef), t: randomBytes(12).toString('base64') });
}

/** Card ids that sort the way `n` does, which is the order the store pages them in. */
function orderedId(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

async function addCard(
  store: InMemoryStore,
  wrappedBy: EnvelopeVaultProvider,
  id: string = randomUUID(),
  change: (vaultRef: string) => string = (vaultRef) => vaultRef,
) {
  const { vaultRef } = await wrappedBy.store({
    tenantId: TENANT,
    classification: 'pan',
    value: '4242424242424242',
    aad: panAad(TENANT, id),
  });
  const stored = change(vaultRef);
  await insertTestCard(store, cardRecord({ id, tenantId: TENANT, userId: id, vaultRef: stored }));
  return stored;
}

async function storeWithOldCard() {
  const store = new InMemoryStore();
  await addCard(store, before);
  return store;
}

async function storeWithCurrentCards(count: number) {
  const store = new InMemoryStore();
  for (let n = 0; n < count; n += 1) await addCard(store, current, orderedId(n));
  return store;
}

function counting(kms: Kms) {
  const calls = { wrap: 0, unwrap: 0 };
  const counted: Kms = {
    keyId: kms.keyId,
    wrap: (plaintext) => {
      calls.wrap += 1;
      return kms.wrap(plaintext);
    },
    unwrap: (wrapped) => {
      calls.unwrap += 1;
      return kms.unwrap(wrapped);
    },
  };
  return { kms: counted, calls };
}

describe('assertCardKeysConfigured', () => {
  it('refuses to serve when stored cards were wrapped by a key it does not hold', async () => {
    await expect(assertCardKeysConfigured(await storeWithOldCard(), current)).rejects.toThrow(
      /wrapped by "old".*LOCKBOX_KMS_PREVIOUS_KEY_ID/,
    );
  });

  it('serves when the key that wrapped stored cards is configured as the previous key', async () => {
    await expect(assertCardKeysConfigured(await storeWithOldCard(), withPrevious)).resolves.toEqual(
      { cards: 1, unparseable: 0 },
    );
  });

  it('refuses to serve when the previous key has the right name and the wrong secret', async () => {
    const store = await storeWithOldCard();
    await addCard(store, current);
    const vault = new EnvelopeVaultProvider(newKms, [new LocalKms('old', 'not-the-old-secret')]);
    await expect(assertCardKeysConfigured(store, vault)).rejects.toThrow(
      /wrapped by "old" do not decrypt.*LOCKBOX_KMS_PREVIOUS_SECRET/,
    );
  });

  it('refuses when cards of the current key id do not unwrap with the current key', async () => {
    const store = await storeWithOldCard();
    await addCard(store, current);
    const vault = new EnvelopeVaultProvider(new LocalKms('new', 'not-the-new-secret'), [oldKms]);
    await expect(assertCardKeysConfigured(store, vault)).rejects.toThrow(
      /wrapped by "new" do not unwrap with the current key of that name.*has changed/,
    );
  });

  it.each([PAGE_SIZE, PAGE_SIZE + 1])('reads a store of %i cards to its end', async (count) => {
    const store = await storeWithCurrentCards(count);
    const list = vi.spyOn(store, 'listCardVaultRefs');
    await expect(assertCardKeysConfigured(store, current)).resolves.toEqual({
      cards: count,
      unparseable: 0,
    });
    expect(list.mock.calls).toEqual([
      [null, PAGE_SIZE],
      [orderedId(PAGE_SIZE - 1), PAGE_SIZE],
    ]);
  });

  it('refuses when a card beyond the first page names a key it does not hold', async () => {
    const store = await storeWithCurrentCards(PAGE_SIZE + 1);
    await addCard(store, before, orderedId(PAGE_SIZE + 1));
    await expect(assertCardKeysConfigured(store, current)).rejects.toThrow(
      /wrapped by "old".*LOCKBOX_KMS_PREVIOUS_KEY_ID.*Cards affected: 1 of 502\./,
    );
  });

  it('refuses after an interrupted rewrap once the earlier key is no longer configured', async () => {
    const store = new InMemoryStore();
    for (let n = 0; n < 160; n += 1) await addCard(store, before, orderedId(n));
    for (const card of await store.listCardVaultRefs(null, 150)) {
      const { vaultRef } = await withPrevious.rewrap(card.vaultRef);
      await store.replaceCardVaultRef(card.tenantId, card.id, card.vaultRef, vaultRef);
    }
    await expect(assertCardKeysConfigured(store, current)).rejects.toThrow(
      /wrapped by "old".*Cards affected: 10 of 160\./,
    );
    await expect(assertCardKeysConfigured(store, withPrevious)).resolves.toEqual({
      cards: 160,
      unparseable: 0,
    });
  });

  it('names every key it does not hold', async () => {
    const store = await storeWithOldCard();
    await addCard(store, new EnvelopeVaultProvider(new LocalKms('older', 'older-secret')));
    await expect(assertCardKeysConfigured(store, current)).rejects.toThrow(
      /wrapped by "old", "older", which.*Cards affected: 2 of 2\./,
    );
  });

  describe.each([
    { key: 'previous', wrappedBy: before },
    { key: 'current', wrappedBy: current },
  ])('with cards wrapped by the $key key', ({ wrappedBy }) => {
    it('starts when the only card has a damaged payload', async () => {
      const store = new InMemoryStore();
      const damaged = await addCard(store, wrappedBy, orderedId(0), (ref) => damage(ref, 'c'));
      await expect(
        withPrevious.verify({
          tenantId: TENANT,
          vaultRef: damaged,
          aad: panAad(TENANT, orderedId(0)),
        }),
      ).rejects.toThrow();
      await expect(assertCardKeysConfigured(store, withPrevious)).resolves.toEqual({
        cards: 1,
        unparseable: 0,
      });
    });

    it('starts when three cards have a tag of another size and data keys that unwrap', async () => {
      const store = new InMemoryStore();
      const stored: string[] = [];
      for (let n = 0; n < 3; n += 1) {
        stored.push(await addCard(store, wrappedBy, orderedId(n), shortTag));
      }
      await expect(assertCardKeysConfigured(store, withPrevious)).resolves.toEqual({
        cards: 3,
        unparseable: 0,
      });
      for (const [n, vaultRef] of stored.entries()) {
        await expect(
          withPrevious.reveal({ tenantId: TENANT, vaultRef, aad: panAad(TENANT, orderedId(n)) }),
        ).rejects.toThrow('Vault bundle has an unexpected nonce or tag length');
      }
    });

    it('starts when the first card has a damaged data key and a later one unwraps', async () => {
      const store = new InMemoryStore();
      await addCard(store, wrappedBy, orderedId(0), (ref) => damage(ref, 'w'));
      await addCard(store, wrappedBy, orderedId(1), (ref) => damage(ref, 'w'));
      await addCard(store, wrappedBy, orderedId(2));
      await expect(assertCardKeysConfigured(store, withPrevious)).resolves.toEqual({
        cards: 3,
        unparseable: 0,
      });
    });
  });

  describe.each<[string, Kms]>([
    [
      'cannot unwrap what it wrapped',
      {
        keyId: 'new',
        wrap: (plaintext) => newKms.wrap(plaintext),
        unwrap: () => Promise.reject(new Error('transit decrypt failed (403)')),
      },
    ],
    [
      'cannot wrap',
      {
        keyId: 'new',
        wrap: () => Promise.reject(new Error('transit encrypt failed (403)')),
        unwrap: (wrapped) => newKms.unwrap(wrapped),
      },
    ],
    [
      'returns other bytes than it wrapped',
      {
        keyId: 'new',
        wrap: (plaintext) => newKms.wrap(plaintext),
        unwrap: () => Promise.resolve(randomBytes(32)),
      },
    ],
  ])('with a current key that %s', (_what, kms) => {
    const vault = new EnvelopeVaultProvider(kms, [oldKms]);
    const refusal = /cannot wrap and unwrap a data key with its current key.*key service settings/;

    it('refuses to serve an empty store', async () => {
      const check = assertCardKeysConfigured(new InMemoryStore(), vault);
      await expect(check).rejects.toThrow(refusal);
      await expect(check).rejects.toHaveProperty('cause', expect.any(Error));
    });

    it('refuses before it reads a stored card', async () => {
      const store = await storeWithOldCard();
      const list = vi.spyOn(store, 'listCardVaultRefs');
      await expect(assertCardKeysConfigured(store, vault)).rejects.toThrow(refusal);
      expect(list).not.toHaveBeenCalled();
    });
  });

  it('names the settings to check, with both ways to sign in to Transit', async () => {
    const kms: Kms = {
      keyId: 'new',
      wrap: () => Promise.reject(new Error('transit encrypt failed (403)')),
      unwrap: (wrapped) => newKms.unwrap(wrapped),
    };
    await expect(
      assertCardKeysConfigured(new InMemoryStore(), new EnvelopeVaultProvider(kms)),
    ).rejects.toThrow(
      'This vault cannot wrap and unwrap a data key with its current key. ' +
        'Check the key service settings: LOCKBOX_KMS, and for Transit LOCKBOX_TRANSIT_ADDR, ' +
        'LOCKBOX_TRANSIT_KEY_NAME and LOCKBOX_TRANSIT_AUTH with either LOCKBOX_TRANSIT_TOKEN ' +
        'or LOCKBOX_TRANSIT_K8S_ROLE.',
    );
  });

  it('keeps the key service error as the cause of its refusal', async () => {
    const kms: Kms = {
      keyId: 'new',
      wrap: () => Promise.reject(new Error('transit encrypt failed (403)')),
      unwrap: (wrapped) => newKms.unwrap(wrapped),
    };
    await expect(
      assertCardKeysConfigured(new InMemoryStore(), new EnvelopeVaultProvider(kms)),
    ).rejects.toHaveProperty('cause.message', 'transit encrypt failed (403)');
  });

  it('counts stored references that do not parse and serves the rest', async () => {
    const store = new InMemoryStore();
    await addCard(store, current);
    await addCard(store, before);
    await addCard(store, current, randomUUID(), () => 'not-a-reference');
    await addCard(store, before, randomUUID(), (ref) =>
      reference({ ...bundle(ref), k: undefined }),
    );
    await expect(assertCardKeysConfigured(store, withPrevious)).resolves.toEqual({
      cards: 4,
      unparseable: 2,
    });
  });

  it('serves a store whose every reference does not parse', async () => {
    const store = new InMemoryStore();
    await addCard(store, current, randomUUID(), () => 'not-a-reference');
    await expect(assertCardKeysConfigured(store, current)).resolves.toEqual({
      cards: 1,
      unparseable: 1,
    });
  });

  it('decrypts no stored card', async () => {
    const store = await storeWithOldCard();
    await addCard(store, current);
    const vault = new EnvelopeVaultProvider(newKms, [oldKms]);
    const verify = vi.spyOn(vault, 'verify');
    const reveal = vi.spyOn(vault, 'reveal');
    await assertCardKeysConfigured(store, vault);
    expect(verify).not.toHaveBeenCalled();
    expect(reveal).not.toHaveBeenCalled();
  });

  it('calls the key service a fixed number of times, however many cards are stored', async () => {
    const store = await storeWithCurrentCards(PAGE_SIZE + 1);
    for (let n = 0; n < 20; n += 1) await addCard(store, before);
    const now = counting(newKms);
    const earlier = counting(oldKms);
    await assertCardKeysConfigured(store, new EnvelopeVaultProvider(now.kms, [earlier.kms]));
    expect(now.calls.wrap).toBe(1);
    expect(now.calls.unwrap).toBeGreaterThanOrEqual(2);
    expect(now.calls.unwrap).toBeLessThanOrEqual(4);
    expect(earlier.calls.wrap).toBe(0);
    expect(earlier.calls.unwrap).toBeGreaterThanOrEqual(1);
    expect(earlier.calls.unwrap).toBeLessThanOrEqual(3);
  });

  it('tries no more than three cards of a key before it refuses', async () => {
    const store = new InMemoryStore();
    for (let n = 0; n < 10; n += 1) await addCard(store, before, orderedId(n));
    const wrong = counting(new LocalKms('old', 'not-the-old-secret'));
    const vault = new EnvelopeVaultProvider(newKms, [wrong.kms]);
    await expect(assertCardKeysConfigured(store, vault)).rejects.toThrow(/do not decrypt/);
    expect(wrong.calls.unwrap).toBe(3);
  });

  it('puts no stored reference into its refusals', async () => {
    const store = new InMemoryStore();
    const vaultRef = await addCard(store, before);
    const refusals = await Promise.allSettled([
      assertCardKeysConfigured(store, current),
      assertCardKeysConfigured(
        store,
        new EnvelopeVaultProvider(newKms, [new LocalKms('old', 'not-the-old-secret')]),
      ),
      assertCardKeysConfigured(
        store,
        new EnvelopeVaultProvider(new LocalKms('old', 'not-the-old-secret')),
      ),
    ]);
    for (const refusal of refusals) {
      expect(refusal.status).toBe('rejected');
      const text = refusal.status === 'rejected' ? String(refusal.reason) : '';
      expect(text).toContain('"old"');
      expect(text).not.toContain(vaultRef);
      expect(text).not.toContain(bundle(vaultRef).w);
      expect(text).not.toContain('not-the-old-secret');
    }
  });

  it('reads nothing for a vault that keeps no wrapping keys', async () => {
    const vault: VaultProvider = {
      name: 'other',
      store: () => Promise.resolve({ vaultRef: 'ref' }),
      reveal: () => Promise.resolve({ value: '' }),
      delete: () => Promise.resolve(),
      health: () => Promise.resolve({ ok: true }),
    };
    const store = await storeWithOldCard();
    const list = vi.spyOn(store, 'listCardVaultRefs');
    await expect(assertCardKeysConfigured(store, vault)).resolves.toEqual({
      cards: 0,
      unparseable: 0,
    });
    expect(list).not.toHaveBeenCalled();
  });
});

describe('buildApp', () => {
  it('does not start on stored cards its vault cannot read', async () => {
    const config = loadConfig({
      NODE_ENV: 'test',
      LOCKBOX_VAULT_PROVIDER: 'envelope',
      LOCKBOX_KMS_KEY_ID: 'new',
      LOCKBOX_KMS_SECRET: 'new-secret',
    });
    await expect(buildApp({ config, store: await storeWithOldCard() })).rejects.toThrow(
      /wrapped by "old"/,
    );
  });
});
