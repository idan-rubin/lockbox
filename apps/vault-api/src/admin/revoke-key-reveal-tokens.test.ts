import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { type AuditStore, InMemoryAuditStore } from '../audit/store.js';
import { InMemoryStore } from '../store/memory.js';
import { insertTestRevealToken } from '../store/test-tokens.js';
import type { RevealTokenRecord } from '../store/types.js';
import { FailingAuditStore, makeClock } from '../test-helpers.js';
import { runKeyCommand } from './keys.js';

const TTL_MS = 300_000;

interface Revoked {
  alreadyRevoked: boolean;
  revealTokensEnded: number;
}

/** A store with one secret key of a tenant, and the revoke-key command run against it. */
async function harness(audit: AuditStore = new InMemoryAuditStore()) {
  const store = new InMemoryStore();
  const clock = makeClock();
  const tenantId = randomUUID();
  const keyId = randomUUID();
  await store.insertApiKey({
    id: keyId,
    tenantId,
    kind: 'secret',
    keyHash: 'a-hash',
    mode: 'test',
  });
  const openToken = async (ofTenant: string = tenantId): Promise<RevealTokenRecord> => {
    const token: RevealTokenRecord = {
      tokenHash: randomUUID(),
      keyId: randomUUID(),
      tenantId: ofTenant,
      userId: 'user-1',
      mandateId: randomUUID(),
      cardId: randomUUID(),
      expiresAt: new Date(clock.now().getTime() + TTL_MS),
      consumedAt: null,
      createdAt: clock.now(),
    };
    await insertTestRevealToken(store, token);
    return token;
  };
  const expiryOf = async (token: RevealTokenRecord) =>
    (await store.getRevealToken(token.tokenHash))?.expiresAt;
  const revoke = async () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runKeyCommand(
      { command: 'revoke-key', keyId },
      {
        store,
        audit,
        now: clock.now,
        out: (line) => out.push(line),
        err: (line) => err.push(line),
      },
    );
    return { code, out, err };
  };
  return { store, clock, keyId, openToken, expiryOf, revoke };
}

describe('revoke-key and the reveal tokens of the tenant', () => {
  it('ends the open reveal tokens of the key\u2019s tenant at the time of the revocation', async () => {
    const { clock, openToken, expiryOf, revoke } = await harness();
    const tokens = [await openToken(), await openToken()];
    const elsewhere = await openToken(randomUUID());
    clock.advanceSeconds(20);

    const { code, out, err } = await revoke();

    expect({ code, err, lines: out.length }).toEqual({ code: 0, err: [], lines: 1 });
    expect(JSON.parse(out[0] ?? 'null') as Revoked).toMatchObject({
      alreadyRevoked: false,
      revealTokensEnded: 2,
    });
    for (const token of tokens) expect(await expiryOf(token)).toEqual(clock.now());
    expect(await expiryOf(elsewhere)).toEqual(elsewhere.expiresAt);
  });

  it('ends the tokens that are open when it runs again for a key that is already revoked', async () => {
    const { clock, openToken, expiryOf, revoke } = await harness();
    await revoke();
    clock.advanceSeconds(20);
    const later = await openToken();
    clock.advanceSeconds(20);

    const { code, out } = await revoke();

    expect(code).toBe(0);
    expect(JSON.parse(out[0] ?? 'null') as Revoked).toMatchObject({
      alreadyRevoked: true,
      revealTokensEnded: 1,
    });
    expect(await expiryOf(later)).toEqual(clock.now());
  });

  it('ends the tokens also when the audit record cannot be written', async () => {
    const { clock, keyId, openToken, expiryOf, revoke } = await harness(new FailingAuditStore());
    const token = await openToken();
    clock.advanceSeconds(20);

    expect(await revoke()).toEqual({
      code: 1,
      out: [],
      err: [`revoke-key: key ${keyId} is revoked, but the audit record could not be written`],
    });
    expect(await expiryOf(token)).toEqual(clock.now());
  });
});
