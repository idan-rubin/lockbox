import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import type {
  CreateMandateResponse,
  RequestRevealTokenResponse,
  RevealCardDetailsResponse,
  TokenizeResponse,
} from '@lockbox/types';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import type { LightMyRequestResponse } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from './app.js';
import { type AuditRecord, InMemoryAuditStore, tokenHashPrefix } from './audit/store.js';
import { hashSecret } from './auth/keys.js';
import { hashRevealToken } from './auth/reveal-token.js';
import { cvvKey, InMemoryCvvStore } from './cvv/store.js';
import type { Database } from './db/client.js';
import * as schema from './db/schema.js';
import { PostgresStore } from './store/postgres.js';
import { insertTestRevealToken } from './store/test-tokens.js';
import {
  createMandate,
  makeClock,
  requestRevealToken,
  reveal,
  SECRET_KEY,
  setupRevealableCard,
  type TestApp,
  TENANT_ID,
  testConfig,
  tokenize,
  USER_ID,
} from './test-helpers.js';

const PAN = '4242424242424242';
const INVALID_REVEAL_TOKEN = {
  error: { code: 'reveal_token_invalid', message: 'Invalid reveal token.' },
};

function eventsNamed(audit: InMemoryAuditStore, event: string): AuditRecord[] {
  return audit.events.filter((e) => e.event === event);
}

async function mintRevealToken(app: TestApp, mandateId: string): Promise<string> {
  return (await requestRevealToken(app, mandateId)).json<RequestRevealTokenResponse>().reveal_token;
}

/** An app with a card that can be revealed and a reveal token minted for it. */
async function setup() {
  const audit = new InMemoryAuditStore();
  const cvv = new InMemoryCvvStore();
  const built = await setupRevealableCard(makeClock(), audit, { options: { cvv } });
  const token = await mintRevealToken(built.app, built.mandateId);
  return { ...built, audit, cvv, token };
}

/** The headers of an answer, without the ones that count time. */
function steadyHeaders(res: LightMyRequestResponse): Record<string, unknown> {
  const { date: _date, 'x-ratelimit-reset': _reset, ...steady } = res.headers;
  return steady;
}

describe('reveal for a tenant that is not active', () => {
  it('answers a suspended tenant’s token exactly as it answers a token nobody issued', async () => {
    const { app, store, token } = await setup();
    await store.setTenantStatus(TENANT_ID, 'suspended');

    const unknown = await reveal(app, 'not-a-real-token');
    const refused = await reveal(app, token);

    expect(refused.statusCode).toBe(401);
    expect(refused.json()).toEqual(INVALID_REVEAL_TOKEN);
    expect(refused.statusCode).toBe(unknown.statusCode);
    expect(refused.rawPayload.equals(unknown.rawPayload)).toBe(true);
    expect(steadyHeaders(refused)).toEqual(steadyHeaders(unknown));
    await app.close();
  });

  it('reads, decrypts and deletes nothing, and uses nothing up', async () => {
    const { app, store, vault, cvv, audit, clock, token, mandateId, cardId } = await setup();
    await store.setTenantStatus(TENANT_ID, 'suspended');
    const untouched = [
      vi.spyOn(store, 'consumeRevealToken'),
      vi.spyOn(store, 'getMandate'),
      vi.spyOn(store, 'consumeMandate'),
      vi.spyOn(store, 'getCardByIdForTenant'),
      vi.spyOn(cvv, 'get'),
      vi.spyOn(cvv, 'delete'),
      vi.spyOn(vault, 'reveal'),
      vi.spyOn(vault, 'delete'),
      vi.spyOn(audit, 'countSince'),
    ];

    expect((await reveal(app, token)).statusCode).toBe(401);

    for (const spy of untouched) expect(spy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    expect(await store.getRevealToken(hashRevealToken(token))).toMatchObject({ consumedAt: null });
    expect((await store.getMandate(TENANT_ID, mandateId))?.consumedAt ?? null).toBeNull();
    expect(await cvv.get(cvvKey(TENANT_ID, cardId), clock.now())).not.toBeNull();
    await app.close();
  });

  it('records the refused reveal once, with the tenant and the reason', async () => {
    const { app, store, audit, token, mandateId, cardId } = await setup();
    await store.setTenantStatus(TENANT_ID, 'suspended');
    audit.events.length = 0;

    expect((await reveal(app, token)).statusCode).toBe(401);

    expect(audit.events).toEqual([
      expect.objectContaining({
        event: 'reveal_failed',
        outcome: 'failure',
        reason: 'tenant_not_active',
        tenantId: TENANT_ID,
        userId: USER_ID,
        presentedUserId: USER_ID,
        mandateId,
        cardId,
        tokenHashPrefix: tokenHashPrefix(hashRevealToken(token)),
        requesterIp: expect.any(String) as string,
        requestId: expect.any(String) as string,
      }),
    ]);
    await app.close();
  });

  it('reveals with the same token once the tenant is active again', async () => {
    const { app, store, audit, token } = await setup();
    await store.setTenantStatus(TENANT_ID, 'suspended');
    expect((await reveal(app, token)).statusCode).toBe(401);
    expect((await reveal(app, token)).statusCode).toBe(401);

    await store.setTenantStatus(TENANT_ID, 'active');
    const revealed = await reveal(app, token);

    expect(revealed.statusCode).toBe(200);
    expect(revealed.json<RevealCardDetailsResponse>()).toMatchObject({
      card_number: PAN,
      card_cvv: '123',
    });
    expect(eventsNamed(audit, 'reveal_failed').map((e) => e.reason)).toEqual([
      'tenant_not_active',
      'tenant_not_active',
    ]);
    expect(eventsNamed(audit, 'reveal_succeeded')).toHaveLength(1);
    await app.close();
  });

  it('reveals with a new token when the first one expired while the tenant was suspended', async () => {
    const { app, store, clock, token, mandateId } = await setup();
    await store.setTenantStatus(TENANT_ID, 'suspended');
    expect((await reveal(app, token)).statusCode).toBe(401);
    clock.advanceSeconds(301);

    await store.setTenantStatus(TENANT_ID, 'active');
    const expired = await reveal(app, token);
    expect(expired.json()).toEqual({
      error: { code: 'reveal_token_expired', message: 'Reveal token expired.' },
    });
    const revealed = await reveal(app, await mintRevealToken(app, mandateId));

    expect(revealed.statusCode).toBe(200);
    expect(revealed.json<RevealCardDetailsResponse>().card_number).toBe(PAN);
    await app.close();
  });

  it('gives the same answer and reason for a token that is used, expired or another user’s', async () => {
    const { app, store, audit, clock, token } = await setup();
    const mandate = (await createMandate(app)).json<CreateMandateResponse>();
    const second = await mintRevealToken(app, mandate.mandate_id);
    expect((await reveal(app, token)).statusCode).toBe(200);
    await store.setTenantStatus(TENANT_ID, 'suspended');
    audit.events.length = 0;

    const used = await reveal(app, token);
    const otherUser = await app.inject({
      method: 'GET',
      url: '/api/v1/wallet/reveal_card_details',
      headers: { authorization: `Bearer ${second}`, 'x-user-id': 'user-2' },
    });
    clock.advanceSeconds(301);
    const expired = await reveal(app, second);

    for (const res of [used, otherUser, expired]) {
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual(INVALID_REVEAL_TOKEN);
    }
    expect(audit.events.map((e) => [e.event, e.reason, e.tenantId, e.presentedUserId])).toEqual([
      ['reveal_failed', 'tenant_not_active', TENANT_ID, USER_ID],
      ['reveal_failed', 'tenant_not_active', TENANT_ID, 'user-2'],
      ['reveal_failed', 'tenant_not_active', TENANT_ID, USER_ID],
    ]);
    await app.close();
  });

  it('refuses the token of a tenant that has no row and leaves it unused', async () => {
    const { app, store, audit, clock } = await setup();
    const tenantId = 'tenant-without-a-row';
    const token = 'token-of-a-tenant-without-a-row';
    const tokenHash = hashRevealToken(token);
    const now = clock.now();
    await insertTestRevealToken(store, {
      tokenHash,
      tenantId,
      userId: USER_ID,
      mandateId: randomUUID(),
      cardId: randomUUID(),
      expiresAt: new Date(now.getTime() + 300_000),
      consumedAt: null,
      createdAt: now,
    });
    expect(await store.getTenantStatus(tenantId)).toBeNull();
    audit.events.length = 0;

    const refused = await reveal(app, token);

    expect(refused.statusCode).toBe(401);
    expect(refused.json()).toEqual(INVALID_REVEAL_TOKEN);
    expect(audit.events.map((e) => [e.event, e.reason, e.tenantId])).toEqual([
      ['reveal_failed', 'tenant_not_active', tenantId],
    ]);
    expect(await store.getRevealToken(tokenHash)).toMatchObject({ consumedAt: null });
    await app.close();
  });

  it('checks the tenant of an active tenant’s token and reveals as before', async () => {
    const { app, store, audit, token } = await setup();
    await store.ensureTenant('tenant-b', 'another tenant');
    await store.setTenantStatus('tenant-b', 'suspended');
    const status = vi.spyOn(store, 'getTenantStatus');

    const revealed = await reveal(app, token);

    expect(revealed.statusCode).toBe(200);
    expect(revealed.json<RevealCardDetailsResponse>().card_number).toBe(PAN);
    expect(status.mock.calls).toEqual([[TENANT_ID]]);
    expect(eventsNamed(audit, 'reveal_failed')).toEqual([]);
    expect(eventsNamed(audit, 'reveal_succeeded')).toHaveLength(1);
    await app.close();
  });
});

describe('reveal for a tenant that is not active, over the Postgres store', () => {
  it('leaves the token, the mandate and the card as they were, and reveals once the tenant is active', async () => {
    const db = drizzle(new PGlite(), { schema });
    await migrate(db, { migrationsFolder: 'drizzle' });
    const store = new PostgresStore(db as unknown as Database);
    const audit = new InMemoryAuditStore();
    const tenantId = randomUUID();
    await store.insertApiKey({
      id: randomUUID(),
      tenantId,
      kind: 'secret',
      keyHash: hashSecret(SECRET_KEY),
      mode: 'test',
    });
    const { app } = await buildApp({ config: testConfig(), store, audit, clock: makeClock().now });
    const cardId = (await tokenize(app)).json<TokenizeResponse>().paymentMethod.id;
    const mandateId = (await createMandate(app)).json<CreateMandateResponse>().mandate_id;
    const token = await mintRevealToken(app, mandateId);
    const tokenHash = hashRevealToken(token);
    const rows = async () => ({
      token: await store.getRevealToken(tokenHash),
      mandate: await store.getMandate(tenantId, mandateId),
      card: await store.getCardByIdForTenant(tenantId, cardId),
    });
    const before = await rows();
    expect(before.token).toMatchObject({ tenantId, consumedAt: null });

    await store.setTenantStatus(tenantId, 'suspended');
    const refused = await reveal(app, token);

    expect(refused.statusCode).toBe(401);
    expect(refused.json()).toEqual(INVALID_REVEAL_TOKEN);
    expect(eventsNamed(audit, 'reveal_failed').map((e) => [e.reason, e.tenantId])).toEqual([
      ['tenant_not_active', tenantId],
    ]);
    expect(await rows()).toEqual(before);

    await store.setTenantStatus(tenantId, 'active');
    const revealed = await reveal(app, token);
    expect(revealed.statusCode).toBe(200);
    expect(revealed.json<RevealCardDetailsResponse>().card_number).toBe(PAN);
    expect((await rows()).token?.consumedAt).toBeInstanceOf(Date);
    await app.close();
  }, 60_000);
});
