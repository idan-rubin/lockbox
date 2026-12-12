import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { LocalKms } from '../crypto/kms.js';
import { InMemoryStore } from '../store/memory.js';
import { cardRecord } from '../store/test-cards.js';
import { panAad } from '../vault/aad.js';
import { EnvelopeVaultProvider } from '../vault/envelope.js';
import type { VaultProvider } from '../vault/provider.js';
import { runAdmin } from './commands.js';

const PAN = '4242424242424242';
const TENANT = randomUUID();
const oldKms = new LocalKms('old', 'old-secret');
const newKms = new LocalKms('new', 'new-secret');
const before = new EnvelopeVaultProvider(oldKms);
const current = new EnvelopeVaultProvider(newKms, [oldKms]);
const currentOnly = new EnvelopeVaultProvider(newKms);

async function addCard(store: InMemoryStore, vault: VaultProvider, aadCardId?: string) {
  const id = randomUUID();
  const { vaultRef } = await vault.store({
    tenantId: TENANT,
    classification: 'pan',
    value: PAN,
    aad: panAad(TENANT, aadCardId ?? id),
  });
  await store.insertCard(cardRecord({ id, tenantId: TENANT, userId: id, vaultRef }));
  return id;
}

async function run(args: string[], store: InMemoryStore, vault: VaultProvider) {
  const lines: string[] = [];
  const code = await runAdmin(args, { store, vault, out: (line) => lines.push(line) });
  return { code, report: JSON.parse(lines[0] ?? 'null') as unknown };
}

async function migratingStore() {
  const store = new InMemoryStore();
  await addCard(store, before);
  await addCard(store, before);
  await addCard(store, current);
  return store;
}

describe('admin verify-keys', () => {
  it.fails('counts stored cards by the key that wrapped them', async () => {
    const { code, report } = await run(['verify-keys'], await migratingStore(), current);
    expect(report).toEqual({
      command: 'verify-keys',
      total: 3,
      current: 1,
      previous: 2,
      unknown: 0,
      unreadable: 0,
      unknownKeyIds: [],
    });
    expect(code).toBe(0);
  });

  it.fails('fails when cards were wrapped by a key the vault does not hold', async () => {
    const { code, report } = await run(['verify-keys'], await migratingStore(), currentOnly);
    expect(report).toEqual({
      command: 'verify-keys',
      total: 3,
      current: 1,
      previous: 0,
      unknown: 2,
      unreadable: 0,
      unknownKeyIds: ['old'],
    });
    expect(code).toBe(1);
  });

  it.fails('fails when a stored card no longer decrypts', async () => {
    const store = new InMemoryStore();
    await addCard(store, current, randomUUID());
    const { code, report } = await run(['verify-keys'], store, current);
    expect(report).toEqual({
      command: 'verify-keys',
      total: 1,
      current: 1,
      previous: 0,
      unknown: 0,
      unreadable: 1,
      unknownKeyIds: [],
    });
    expect(code).toBe(1);
  });
});

describe('admin rewrap-keys', () => {
  it.fails('moves every stored card to the current key', async () => {
    const store = await migratingStore();
    const { code, report } = await run(['rewrap-keys'], store, current);
    expect(report).toEqual({
      command: 'rewrap-keys',
      total: 3,
      rewrapped: 2,
      current: 1,
      failed: 0,
    });
    expect(code).toBe(0);

    const after = await run(['verify-keys'], store, currentOnly);
    expect(after.report).toEqual({
      command: 'verify-keys',
      total: 3,
      current: 3,
      previous: 0,
      unknown: 0,
      unreadable: 0,
      unknownKeyIds: [],
    });
    for (const card of await store.listCardVaultRefs(null, 10)) {
      const { value } = await currentOnly.reveal({
        tenantId: card.tenantId,
        vaultRef: card.vaultRef,
        aad: panAad(card.tenantId, card.id),
      });
      expect(value).toBe(PAN);
    }
  });

  it.fails('leaves a card it cannot read untouched and reports it', async () => {
    const store = await migratingStore();
    const stuck = await addCard(
      store,
      new EnvelopeVaultProvider(new LocalKms('lost', 'lost-secret')),
    );
    const stuckRef = (await store.getCardByIdForTenant(TENANT, stuck))?.vaultRef;
    const { code, report } = await run(['rewrap-keys'], store, current);
    expect(report).toEqual({
      command: 'rewrap-keys',
      total: 4,
      rewrapped: 2,
      current: 1,
      failed: 1,
    });
    expect(code).toBe(1);
    expect((await store.getCardByIdForTenant(TENANT, stuck))?.vaultRef).toBe(stuckRef);
  });
});

describe('admin', () => {
  it.fails('rejects a command it does not know', async () => {
    const lines: string[] = [];
    const code = await runAdmin(['drop-everything'], {
      store: new InMemoryStore(),
      vault: current,
      out: (line) => lines.push(line),
    });
    expect(code).toBe(2);
    expect(lines.join('\n')).toContain('verify-keys');
  });
});
