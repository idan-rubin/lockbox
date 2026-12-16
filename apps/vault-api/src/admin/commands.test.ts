import { randomUUID } from 'node:crypto';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { describe, expect, it } from 'vitest';
import { InMemoryAuditStore } from '../audit/store.js';
import { type Kms, LocalKms } from '../crypto/kms.js';
import { InMemoryStore } from '../store/memory.js';
import { cardRecord, insertTestCard } from '../store/test-cards.js';
import { insertTestRevealToken } from '../store/test-tokens.js';
import { metadataAad, panAad } from '../vault/aad.js';
import { EnvelopeVaultProvider } from '../vault/envelope.js';
import { assertCardKeysConfigured } from '../vault/key-check.js';
import type { RevealInput, VaultProvider } from '../vault/provider.js';
import { ProviderBackedVault } from '../vault/provider-backed.js';
import { runAdmin, USAGE } from './commands.js';

const PAN = '4242424242424242';
const TENANT = randomUUID();
const oldKms = new LocalKms('old', 'old-secret');
const newKms = new LocalKms('new', 'new-secret');
const before = new EnvelopeVaultProvider(oldKms);
const current = new EnvelopeVaultProvider(newKms, [oldKms]);
const currentOnly = new EnvelopeVaultProvider(newKms);

const lostKey = new EnvelopeVaultProvider(new LocalKms('lost', 'lost-secret'));
// Its key named "lost" is not the one that wrapped the cards. A run meets what a wrong secret
// or a key service that does not answer gives it: the key is known and nothing decrypts.
const previousWithWrongKey = [oldKms, new LocalKms('lost', 'not-the-lost-secret')];
const failing = new EnvelopeVaultProvider(newKms, previousWithWrongKey);
const wrappedBy = {
  ok: before,
  bad: lostKey,
  unknown: new EnvelopeVaultProvider(new LocalKms('gone', 'gone-secret')),
  current,
};
type CardKind = keyof typeof wrappedBy;

const STOP_REASON = 'The key service may be unreachable or the key wrong.';

async function addCard(
  store: InMemoryStore,
  vault: VaultProvider,
  { id = randomUUID(), aadCardId = id }: { id?: string; aadCardId?: string } = {},
) {
  const { vaultRef } = await vault.store({
    tenantId: TENANT,
    classification: 'pan',
    value: PAN,
    aad: panAad(TENANT, aadCardId),
  });
  await insertTestCard(store, cardRecord({ id, tenantId: TENANT, userId: id, vaultRef }));
  return id;
}

// Cards are read in id order, so these ids fix the order a run meets them in.
function idAt(position: number): string {
  return `${position.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`;
}

async function fill<S extends InMemoryStore>(store: S, kinds: readonly CardKind[]): Promise<S> {
  for (const [position, kind] of kinds.entries()) {
    await addCard(store, wrappedBy[kind], { id: idAt(position) });
  }
  return store;
}

function storeOf(kinds: readonly CardKind[]) {
  return fill(new InMemoryStore(), kinds);
}

function cards(count: number, kind: CardKind): CardKind[] {
  return Array.from({ length: count }, () => kind);
}

const NOW = new Date('2030-06-01T03:00:00.000Z');
const DAY_MS = 86_400_000;

async function run(
  args: string[],
  store: InMemoryStore,
  vault: VaultProvider,
  purge: { audit?: InMemoryAuditStore; retentionDays?: number } = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runAdmin(args, {
    store,
    vault,
    audit: purge.audit ?? new InMemoryAuditStore(),
    now: () => NOW,
    retention: { retentionDays: purge.retentionDays ?? 90, auditRetentionDays: 400 },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, report: JSON.parse(out[0] ?? 'null') as unknown, out, err };
}

async function migratingStore() {
  const store = new InMemoryStore();
  await addCard(store, before);
  await addCard(store, before);
  await addCard(store, current);
  return store;
}

async function storedRef(store: InMemoryStore, id: string) {
  return (await store.getCardByIdForTenant(TENANT, id))?.vaultRef ?? '';
}

/** A vault whose check of a stored card fails the way the test says. */
class UnverifiableVault extends EnvelopeVaultProvider {
  constructor(
    private readonly failure: (vaultRef: string) => Error,
    previous: readonly Kms[] = [oldKms],
  ) {
    super(newKms, previous);
  }

  override verify({ vaultRef }: RevealInput): Promise<void> {
    return Promise.reject(this.failure(vaultRef));
  }
}

/** A vault that hands every rewrap the same reference. */
class RewrapsTo extends EnvelopeVaultProvider {
  constructor(private readonly rewrapped: { vaultRef: string }) {
    super(newKms, [oldKms]);
  }

  override rewrap(): Promise<{ vaultRef: string }> {
    return Promise.resolve(this.rewrapped);
  }
}

/** A store in which another writer changes the chosen cards just before a swap reaches them. */
class RacingStore extends InMemoryStore {
  readonly concurrent = new Map<string, string>();

  override async replaceCardVaultRef(tenantId: string, cardId: string, from: string, to: string) {
    const other = this.concurrent.get(cardId);
    if (other !== undefined) await super.replaceCardVaultRef(tenantId, cardId, from, other);
    return super.replaceCardVaultRef(tenantId, cardId, from, to);
  }
}

describe('admin verify-keys', () => {
  it('counts stored cards by the key that wrapped them', async () => {
    const { code, report, err } = await run(['verify-keys'], await migratingStore(), current);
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
    expect(err).toEqual([]);
  });

  it('fails when cards were wrapped by a key the vault does not hold', async () => {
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

  it('fails when a stored card no longer decrypts', async () => {
    const store = new InMemoryStore();
    await addCard(store, current, { aadCardId: randomUUID() });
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

  it('prints one compact line that tells the deploy script no card needs the previous key', async () => {
    const store = new InMemoryStore();
    await addCard(store, current);
    const { code, out } = await run(['verify-keys'], store, current);
    expect(out).toEqual([
      '{"command":"verify-keys","total":1,"current":1,"previous":0,"unknown":0,"unreadable":0,"unknownKeyIds":[]}',
    ]);
    // scripts/deploy.sh reads this text before it retires the previous key.
    expect(out[0]).toContain('"previous":0,');
    expect(code).toBe(0);
  });

  it('checks every card of a store larger than one page', async () => {
    const store = await storeOf(cards(450, 'ok'));
    const { code, report } = await run(['verify-keys'], store, current);
    expect(report).toEqual({
      command: 'verify-keys',
      total: 450,
      current: 0,
      previous: 450,
      unknown: 0,
      unreadable: 0,
      unknownKeyIds: [],
    });
    expect(code).toBe(0);
  });

  it('names each card it could not check, the key it names and why', async () => {
    const store = new InMemoryStore();
    const unknown = await addCard(store, before, { id: idAt(0) });
    const unparsed = idAt(1);
    await insertTestCard(
      store,
      cardRecord({ id: unparsed, tenantId: TENANT, vaultRef: 'not-a-reference' }),
    );
    const unreadable = await addCard(store, currentOnly, { id: idAt(2), aadCardId: idAt(3) });

    const { err } = await run(['verify-keys'], store, currentOnly);
    expect(err).toEqual([
      `verify-keys: unknown card ${unknown} tenant ${TENANT} key "old": this vault does not hold that key`,
      `verify-keys: unknown card ${unparsed} tenant ${TENANT} key unparsed: the reference does not parse`,
      `verify-keys: unreadable card ${unreadable} tenant ${TENANT} key "new": Error`,
    ]);
  });

  it('never writes a stored reference or key material', async () => {
    const store = await storeOf(['unknown', 'bad']);
    // As a JSON parser does, this error quotes the start of what it was given.
    const quoting = new UnverifiableVault(
      (vaultRef) => new SyntaxError(`Unexpected token, "${vaultRef.slice(0, 10)}"... is not JSON`),
      previousWithWrongKey,
    );
    const verified = await run(['verify-keys'], store, failing);
    const quoted = await run(['verify-keys'], store, quoting);
    const rewrapped = await run(['rewrap-keys'], store, failing);
    const written = [verified, quoted, rewrapped].flatMap(({ out, err }) => [...out, ...err]);
    expect(written).toHaveLength(9);

    const secrets = (await store.listCardVaultRefs(null, 10)).flatMap(({ vaultRef }) => {
      const bundle = JSON.parse(Buffer.from(vaultRef, 'base64url').toString('utf8')) as Record<
        string,
        unknown
      >;
      return [vaultRef.slice(0, 10), bundle.w, bundle.i, bundle.t, bundle.c];
    });
    expect(secrets.every((part) => typeof part === 'string' && part.length >= 10)).toBe(true);
    for (const secret of secrets) expect(written.join('\n')).not.toContain(secret);
    expect(quoted.err).toEqual([
      `verify-keys: unknown card ${idAt(0)} tenant ${TENANT} key "gone": this vault does not hold that key`,
      `verify-keys: unreadable card ${idAt(1)} tenant ${TENANT} key "lost": invalid JSON`,
    ]);
  });

  it('keeps provider messages that quote the reference out of both commands', async () => {
    const store = await storeOf(['ok']);
    const quoting = new UnverifiableVault(
      (vaultRef) => new Error(`failed for ${vaultRef}\nprivate provider details`),
    );
    const verified = await run(['verify-keys'], store, quoting);
    const rewrapped = await run(['rewrap-keys'], store, quoting);
    expect(verified.err).toEqual([
      `verify-keys: unreadable card ${idAt(0)} tenant ${TENANT} key "old": Error`,
    ]);
    expect(rewrapped.err).toEqual([
      `rewrap-keys: failed card ${idAt(0)} tenant ${TENANT} key "old": Error`,
    ]);
  });

  it('stops once ten cards in a row do not decrypt', async () => {
    const store = await storeOf(cards(12, 'bad'));
    const { code, out, err } = await run(['verify-keys'], store, failing);
    expect(out).toEqual([
      '{"command":"verify-keys","total":10,"current":0,"previous":10,"unknown":0,"unreadable":10,"unknownKeyIds":[],"stopped":true}',
    ]);
    expect(code).toBe(1);
    expect(err).toHaveLength(11);
    expect(err[9]).toContain(
      `verify-keys: unreadable card ${idAt(9)} tenant ${TENANT} key "lost": `,
    );
    expect(err[10]).toBe(
      `verify-keys: stopped after 10 cards in a row failed to decrypt. ${STOP_REASON}`,
    );
  });

  it('starts the count again after a card that decrypts', async () => {
    const store = await storeOf([...cards(9, 'bad'), 'ok', ...cards(9, 'bad')]);
    const { code, report, err } = await run(['verify-keys'], store, failing);
    expect(report).toEqual({
      command: 'verify-keys',
      total: 19,
      current: 0,
      previous: 19,
      unknown: 0,
      unreadable: 18,
      unknownKeyIds: [],
    });
    expect(code).toBe(1);
    expect(err).toHaveLength(18);
  });

  it('leaves cards of an unknown key out of the count, which they neither add to nor end', async () => {
    const apart = await storeOf([...cards(5, 'bad'), ...cards(6, 'unknown'), ...cards(4, 'bad')]);
    const complete = await run(['verify-keys'], apart, failing);
    expect(complete.report).toEqual({
      command: 'verify-keys',
      total: 15,
      current: 0,
      previous: 9,
      unknown: 6,
      unreadable: 9,
      unknownKeyIds: ['gone'],
    });

    const between = await storeOf([...cards(5, 'bad'), 'unknown', ...cards(6, 'bad')]);
    const stopped = await run(['verify-keys'], between, failing);
    expect(stopped.report).toEqual({
      command: 'verify-keys',
      total: 11,
      current: 0,
      previous: 10,
      unknown: 1,
      unreadable: 10,
      unknownKeyIds: ['gone'],
      stopped: true,
    });
    expect(stopped.code).toBe(1);
  });
});

describe('admin rewrap-keys', () => {
  it('retains the previous key until the metadata of a current card has moved too', async () => {
    const store = new InMemoryStore();
    const id = randomUUID();
    const pan = await current.store({
      tenantId: TENANT,
      classification: 'pan',
      value: PAN,
      aad: panAad(TENANT, id),
    });
    const metadata = {
      tenantId: TENANT,
      classification: 'metadata' as const,
      value: '{"card_holder":"Ada"}',
      aad: metadataAad(TENANT, id),
    };
    const old = await before.store(metadata);
    await insertTestCard(
      store,
      cardRecord({ id, tenantId: TENANT, vaultRef: pan.vaultRef, metadataRef: old.vaultRef }),
    );
    await expect(assertCardKeysConfigured(store, currentOnly)).rejects.toThrow(/old/);
    expect((await run(['verify-keys'], store, current)).report).toMatchObject({
      total: 1,
      previous: 1,
      unreadable: 0,
    });
    expect((await run(['rewrap-keys'], store, current)).report).toMatchObject({
      rewrapped: 1,
      failed: 0,
    });
    const [card] = await store.listCardVaultRefs(null, 10);
    if (!card?.metadataRef) throw new Error('Missing metadata');
    expect(card.vaultRef).toBe(pan.vaultRef);
    expect(
      await currentOnly.reveal({ tenantId: TENANT, vaultRef: card.metadataRef, aad: metadata.aad }),
    ).toEqual({ value: metadata.value });
    expect((await run(['verify-keys'], store, currentOnly)).code).toBe(0);
  });

  it('moves every stored card to the current key', async () => {
    const store = await migratingStore();
    const { code, report, err } = await run(['rewrap-keys'], store, current);
    expect(report).toEqual({
      command: 'rewrap-keys',
      total: 3,
      rewrapped: 2,
      current: 1,
      failed: 0,
    });
    expect(code).toBe(0);
    expect(err).toEqual([]);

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

  it('leaves a card it cannot read untouched and reports it', async () => {
    const store = await migratingStore();
    const stuck = await addCard(store, lostKey);
    const stuckRef = await storedRef(store, stuck);
    const { code, out, err } = await run(['rewrap-keys'], store, current);
    expect(out).toEqual([
      '{"command":"rewrap-keys","total":4,"rewrapped":2,"current":1,"failed":1}',
    ]);
    expect(code).toBe(1);
    expect(await storedRef(store, stuck)).toBe(stuckRef);
    expect(err).toEqual([
      `rewrap-keys: failed card ${stuck} tenant ${TENANT} key "lost": this vault does not hold that key`,
    ]);
  });

  it('rewraps every card of a store larger than one page', async () => {
    const store = await storeOf(cards(450, 'ok'));
    const { code, report } = await run(['rewrap-keys'], store, current);
    expect(report).toEqual({
      command: 'rewrap-keys',
      total: 450,
      rewrapped: 450,
      current: 0,
      failed: 0,
    });
    expect(code).toBe(0);
    const after = await run(['verify-keys'], store, currentOnly);
    expect(after.report).toMatchObject({ total: 450, current: 450, unreadable: 0 });
  });

  it('keeps the stored reference when the rewrapped one does not verify', async () => {
    const store = new InMemoryStore();
    const id = await addCard(store, before);
    const stored = await storedRef(store, id);
    // A reference that decrypts for another card only.
    const elsewhere = await current.store({
      tenantId: TENANT,
      classification: 'pan',
      value: PAN,
      aad: panAad(TENANT, randomUUID()),
    });

    const { code, report, err } = await run(['rewrap-keys'], store, new RewrapsTo(elsewhere));
    expect(report).toEqual({
      command: 'rewrap-keys',
      total: 1,
      rewrapped: 0,
      current: 0,
      failed: 1,
    });
    expect(code).toBe(1);
    expect(await storedRef(store, id)).toBe(stored);
    expect(err).toEqual([`rewrap-keys: failed card ${id} tenant ${TENANT} key "old": Error`]);
  });

  it('reports the database code without either reference when a swap fails', async () => {
    const store = await storeOf(['ok']);
    const stored = await storedRef(store, idAt(0));
    store.replaceCardVaultRef = (_tenant, _id, from, to) => {
      const cause = Object.assign(new Error('private details'), {
        code: '40001',
        severity: 'ERROR',
      });
      return Promise.reject(new DrizzleQueryError('update cards', [from, to], cause));
    };

    const { code, err, report } = await run(['rewrap-keys'], store, current);
    expect(code).toBe(1);
    expect(report).toMatchObject({ rewrapped: 0, failed: 1 });
    expect(err).toEqual([
      `rewrap-keys: failed card ${idAt(0)} tenant ${TENANT} key "old": database error 40001`,
    ]);
    expect(await storedRef(store, idAt(0))).toBe(stored);
  });

  it('keeps a reference that changed between the listing and the swap', async () => {
    const store = new RacingStore();
    const id = await addCard(store, before);
    const concurrent = (await current.rewrap(await storedRef(store, id))).vaultRef;
    store.concurrent.set(id, concurrent);

    const { code, report, err } = await run(['rewrap-keys'], store, current);
    expect(report).toEqual({
      command: 'rewrap-keys',
      total: 1,
      rewrapped: 0,
      current: 0,
      failed: 1,
    });
    expect(code).toBe(1);
    expect(await storedRef(store, id)).toBe(concurrent);
    expect(err).toEqual([
      `rewrap-keys: failed card ${id} tenant ${TENANT} key "old": the stored reference changed during the run`,
    ]);
  });

  it('stops once ten cards in a row do not rewrap', async () => {
    const store = await storeOf(cards(12, 'bad'));
    const stored = await store.listCardVaultRefs(null, 20);
    const { code, out, err } = await run(['rewrap-keys'], store, failing);
    expect(out).toEqual([
      '{"command":"rewrap-keys","total":10,"rewrapped":0,"current":0,"failed":10,"stopped":true}',
    ]);
    expect(code).toBe(1);
    expect(err).toHaveLength(11);
    expect(err[9]).toContain(`rewrap-keys: failed card ${idAt(9)} tenant ${TENANT} key "lost": `);
    expect(err[10]).toBe(
      `rewrap-keys: stopped after 10 cards in a row failed to rewrap. ${STOP_REASON}`,
    );
    expect(await store.listCardVaultRefs(null, 20)).toEqual(stored);
  });

  it('starts the count again after a card that rewraps', async () => {
    const store = await storeOf([...cards(9, 'bad'), 'ok', ...cards(9, 'bad')]);
    const { code, report } = await run(['rewrap-keys'], store, failing);
    expect(report).toEqual({
      command: 'rewrap-keys',
      total: 19,
      rewrapped: 1,
      current: 0,
      failed: 18,
    });
    expect(code).toBe(1);
  });

  it('leaves cards that need no key service out of the count, which they neither add to nor end', async () => {
    const store = await storeOf([
      ...cards(5, 'bad'),
      'current',
      'unknown',
      ...cards(5, 'bad'),
      'ok',
    ]);
    const { code, report } = await run(['rewrap-keys'], store, failing);
    expect(report).toEqual({
      command: 'rewrap-keys',
      total: 12,
      rewrapped: 0,
      current: 1,
      failed: 11,
      stopped: true,
    });
    expect(code).toBe(1);
  });

  it('does not take a lost swap for a key service that fails', async () => {
    const store = await fill(new RacingStore(), [...cards(9, 'bad'), 'ok', ...cards(9, 'bad')]);
    store.concurrent.set(idAt(9), (await current.rewrap(await storedRef(store, idAt(9)))).vaultRef);
    const { code, report } = await run(['rewrap-keys'], store, failing);
    expect(report).toEqual({
      command: 'rewrap-keys',
      total: 19,
      rewrapped: 0,
      current: 0,
      failed: 19,
    });
    expect(code).toBe(1);
  });
});

describe('admin purge', () => {
  function expiredToken(daysAgo: number) {
    const expiresAt = new Date(NOW.getTime() - daysAgo * DAY_MS);
    return {
      tokenHash: randomUUID(),
      keyId: randomUUID(),
      tenantId: TENANT,
      userId: 'user-1',
      mandateId: randomUUID(),
      cardId: randomUUID(),
      expiresAt,
      consumedAt: null,
      createdAt: expiresAt,
    };
  }

  async function storeWithTokens() {
    const store = new InMemoryStore();
    const tokens = [expiredToken(91), expiredToken(2)];
    for (const token of tokens) await insertTestRevealToken(store, token, NOW);
    return { store, tokens };
  }

  it('deletes what is past its retention period and prints the counts on one line', async () => {
    const { store, tokens } = await storeWithTokens();
    const audit = new InMemoryAuditStore();
    await audit.record({
      tenantId: TENANT,
      userId: 'user-1',
      mandateId: null,
      cardId: null,
      event: 'card_saved',
      outcome: 'success',
      at: new Date(NOW.getTime() - 401 * DAY_MS),
    });

    const { code, out, err } = await run(['purge'], store, current, { audit });

    expect(code).toBe(0);
    expect(out).toEqual(['{"command":"purge","tokens":1,"mandates":0,"cards":0,"audit":1}']);
    expect(err).toEqual([]);
    expect(await store.getRevealToken(tokens[0]?.tokenHash ?? '')).toBeNull();
    expect(await store.getRevealToken(tokens[1]?.tokenHash ?? '')).not.toBeNull();
    expect(audit.events).toEqual([
      expect.objectContaining({
        event: 'data_purged',
        actor: 'system',
        reason: 'tokens=1,mandates=0,cards=0,audit=1',
        at: NOW,
      }),
    ]);
  });

  it('keeps rows for the retention period it is given', async () => {
    const { store } = await storeWithTokens();
    const { report } = await run(['purge'], store, current, { retentionDays: 1 });
    expect(report).toMatchObject({ command: 'purge', tokens: 2 });
  });

  it('runs with a vault provider whose references it cannot rewrap', async () => {
    const opaque = new ProviderBackedVault({ baseUrl: 'https://vault.example', token: 'token' });
    const { store } = await storeWithTokens();
    const { code, report, err } = await run(['purge'], store, opaque);
    expect(code).toBe(0);
    expect(report).toMatchObject({ command: 'purge', tokens: 1 });
    expect(err).toEqual([]);
  });

  it('fails when the store cannot be purged, and prints no counts', async () => {
    const { store } = await storeWithTokens();
    const failure = new Error('store unavailable');
    store.purgeMandates = () => Promise.reject(failure);
    const out: string[] = [];
    await expect(
      runAdmin(['purge'], {
        store,
        vault: current,
        audit: new InMemoryAuditStore(),
        now: () => NOW,
        retention: { retentionDays: 90, auditRetentionDays: 400 },
        out: (line) => out.push(line),
        err: (line) => out.push(line),
      }),
    ).rejects.toBe(failure);
    expect(out).toEqual([]);
  });
});

describe('admin', () => {
  it('rejects unknown commands and extra maintenance arguments at dispatch', async () => {
    for (const args of [
      ['drop-everything'],
      [],
      ['purge', '--dry-run'],
      ['rewrap-keys', '--tenant', TENANT],
      ['verify-keys', 'extra'],
    ]) {
      const { code, out, err } = await run(args, new InMemoryStore(), current);
      expect(code).toBe(2);
      expect(err).toEqual([USAGE]);
      expect(USAGE).toMatch(/^usage: node dist\/admin\.js <command>\n {2}verify-keys\n/);
      expect(out).toEqual([]);
    }
  });

  it('refuses a vault provider whose references it cannot rewrap', async () => {
    const opaque = new ProviderBackedVault({ baseUrl: 'https://vault.example', token: 'token' });
    for (const command of ['verify-keys', 'rewrap-keys']) {
      const { code, out, err } = await run([command], await migratingStore(), opaque);
      expect(code).toBe(2);
      expect(err).toEqual([`${command} needs LOCKBOX_VAULT_PROVIDER=envelope`]);
      expect(out).toEqual([]);
    }
  });
});
