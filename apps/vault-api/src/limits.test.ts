import type {
  CreateMandateResponse,
  PaymentMethod,
  RequestRevealTokenResponse,
  TokenizeResponse,
} from '@lockbox/types';
import RedisMock from 'ioredis-mock';
import { describe, expect, it, vi } from 'vitest';
import { type AuditRecord, InMemoryAuditStore } from './audit/store.js';
import { hashSecret } from './auth/keys.js';
import { InMemoryCvvStore } from './cvv/store.js';
import {
  buildTestApp,
  createMandate,
  makeClock,
  requestRevealToken,
  reveal,
  SECRET_KEY_ID,
  sessionHeaders,
  setupRevealableCard,
  skHeaders,
  TENANT_ID,
  type TestApp,
  tokenize,
  USER_ID,
} from './test-helpers.js';
import { UnconfirmedVaultWrite } from './vault/provider.js';

const CARD_LIMIT = { error: { code: 'validation_error', message: 'Card limit reached' } };
const TOO_MANY = { error: { code: 'rate_limited', message: 'Too many requests.' } };
const UNAVAILABLE = {
  error: { code: 'service_unavailable', message: 'Service temporarily unavailable.' },
};

async function listCards(app: TestApp, headers = skHeaders): Promise<PaymentMethod[]> {
  const res = await app.inject({ method: 'GET', url: '/api/iframe/cards', headers });
  return res.json<PaymentMethod[]>();
}

describe('cards per user', () => {
  it('refuses another card once the user has the configured number of active cards', async () => {
    const { app, vault } = await buildTestApp(makeClock(), new InMemoryAuditStore(), {
      env: { LOCKBOX_MAX_CARDS_PER_USER: '2' },
    });
    const first = (await tokenize(app)).json<TokenizeResponse>();
    expect((await tokenize(app)).statusCode).toBe(200);
    const stored = vi.spyOn(vault, 'store');

    const refused = await tokenize(app);
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toEqual(CARD_LIMIT);
    // The refused card number never reaches the vault.
    expect(stored).not.toHaveBeenCalled();
    expect(await listCards(app)).toHaveLength(2);

    // The limit is the user's own: another user of the tenant is not held to this one's cards.
    const other = { ...skHeaders, 'x-user-id': 'user-2' };
    expect((await tokenize(app, {}, other)).statusCode).toBe(200);

    // A deleted card no longer counts.
    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/iframe/cards/${first.paymentMethod.id}`,
      headers: skHeaders,
    });
    expect(deleted.statusCode).toBeLessThan(300);
    expect((await tokenize(app)).statusCode).toBe(200);
    expect((await tokenize(app)).json()).toEqual(CARD_LIMIT);
  });

  // Asked of the service: the route itself takes no more than 20 requests a minute.
  it('allows 20 cards for one user unless configured otherwise', async () => {
    const { service } = await buildTestApp();
    const card = { card_number: '4242424242424242', card_exp: '12/30', card_holder: 'Test' };
    for (let i = 0; i < 20; i += 1) {
      await expect(service.tokenizeCard(TENANT_ID, USER_ID, card)).resolves.toBeDefined();
    }
    await expect(service.tokenizeCard(TENANT_ID, USER_ID, card)).rejects.toMatchObject({
      statusCode: 400,
      code: 'validation_error',
      message: 'Card limit reached',
    });
  });

  it('honors an active limit over 200 when no row limit is configured', async () => {
    const { service } = await buildTestApp(undefined, undefined, {
      env: { LOCKBOX_MAX_CARDS_PER_USER: '201' },
    });
    const card = { card_number: '4242424242424242', card_exp: '12/30', card_holder: 'Test' };
    for (let i = 0; i < 201; i++) {
      await service.tokenizeCard(TENANT_ID, USER_ID, card);
    }
    await expect(service.tokenizeCard(TENANT_ID, USER_ID, card)).rejects.toThrow(
      'Card limit reached',
    );
  });

  it('reports an invalid card as invalid, also for a user at the limit', async () => {
    const { app } = await buildTestApp(makeClock(), new InMemoryAuditStore(), {
      env: { LOCKBOX_MAX_CARDS_PER_USER: '1' },
    });
    expect((await tokenize(app)).statusCode).toBe(200);
    const res = await tokenize(app, { card_number: '4242424242424241' });
    expect(res.json()).toEqual({
      error: { code: 'validation_error', message: 'Invalid card number' },
    });
  });
});

describe('card capacity across a tenant', () => {
  const oneCard = { env: { LOCKBOX_MAX_CARDS_PER_TENANT: '1' } };
  const externalVault = {
    env: {
      ...oneCard.env,
      LOCKBOX_VAULT_PROVIDER: 'provider-backed',
      LOCKBOX_VAULT_URL: 'https://vault.example',
      LOCKBOX_VAULT_TOKEN: 'test',
    },
  };

  it('shares the last slot across sessions and keys before making a vault call', async () => {
    const { app, store, vault } = await buildTestApp(undefined, undefined, oneCard);
    const alice = await sessionHeaders(app, 'alice');
    const bob = await sessionHeaders(app, 'bob');
    const save = vi.spyOn(vault, 'store');
    const answers = await Promise.all(
      [alice, bob, skHeaders].map((headers) => tokenize(app, { cvv: undefined }, headers)),
    );
    expect(answers.map((res) => res.statusCode).sort()).toEqual([200, 400, 400]);
    for (const res of answers.filter((res) => res.statusCode === 400)) {
      expect(res.json()).toEqual(CARD_LIMIT);
    }
    expect(save).toHaveBeenCalledTimes(2);
    expect(await store.listCardVaultRefs(null, 10)).toHaveLength(1);
    expect((await tokenize(app, {}, await sessionHeaders(app, 'carol'))).json()).toEqual(
      CARD_LIMIT,
    );
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('releases capacity on a failed wrap and removes all three secrets after a failed insert', async () => {
    const cvv = new InMemoryCvvStore();
    const { app, store, vault } = await buildTestApp(undefined, undefined, {
      env: { ...oneCard.env, LOCKBOX_MAX_CARD_ROWS_PER_TENANT: '1' },
      options: { cvv },
    });
    vi.spyOn(vault, 'store').mockRejectedValueOnce(new Error('wrap failed'));
    expect((await tokenize(app)).statusCode).toBe(500);
    const remove = vi.spyOn(vault, 'delete');
    const clear = vi.spyOn(cvv, 'delete');
    vi.spyOn(store, 'insertCard').mockRejectedValueOnce(new Error('insert failed'));
    expect((await tokenize(app)).statusCode).toBe(500);
    expect(remove).toHaveBeenCalledTimes(3);
    expect(clear).toHaveBeenCalledOnce();
    expect(await listCards(app)).toEqual([]);
    expect((await tokenize(app)).statusCode).toBe(200);
    expect(await listCards(app)).toMatchObject([{ isDefault: true }]);
  });

  it('keeps the slot charged if a provider object cannot be removed', async () => {
    const { app, store, vault } = await buildTestApp(undefined, undefined, oneCard);
    vi.spyOn(store, 'insertCard').mockRejectedValueOnce(new Error('insert failed'));
    vi.spyOn(vault, 'delete').mockRejectedValueOnce(new Error('delete unavailable'));
    expect((await tokenize(app, { cvv: undefined })).statusCode).toBe(500);
    expect(await listCards(app)).toEqual([]);
    expect((await tokenize(app)).json()).toEqual(CARD_LIMIT);
  });

  it.each([
    ['unknown host', { code: 'ENOTFOUND' }],
    ['connection refused', { code: 'ECONNREFUSED' }],
    ['temporary DNS failure', { code: 'EAI_AGAIN' }],
    ['unreachable host', { code: 'EHOSTUNREACH' }],
    ['unreachable network', { code: 'ENETUNREACH' }],
    ['connection timeout', { code: 'UND_ERR_CONNECT_TIMEOUT' }],
    ['TCP connect timeout', { code: 'ETIMEDOUT', syscall: 'connect' }],
  ] as const)('frees the slot after %s so the next save succeeds', async (_name, cause) => {
    const { app } = await buildTestApp(undefined, undefined, externalVault);
    const send = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new TypeError('fetch failed', { cause }))
      .mockResolvedValueOnce(Response.json({ id: 'saved' }))
      .mockResolvedValueOnce(Response.json({ id: 'metadata' }));
    try {
      expect((await tokenize(app)).statusCode).toBe(500);
      expect((await tokenize(app, { cvv: undefined })).statusCode).toBe(200);
    } finally {
      send.mockRestore();
      await app.close();
    }
  });

  it.each([
    { code: 'ECONNRESET' },
    { code: 'ETIMEDOUT' },
    { code: 'ENETUNREACH', syscall: 'write' },
  ])('keeps the slot when the provider might have received a write ($code)', async (cause) => {
    const { app } = await buildTestApp(undefined, undefined, externalVault);
    const send = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 400 }))
      .mockRejectedValueOnce(new TypeError('fetch failed', { cause }));
    try {
      expect((await tokenize(app)).statusCode).toBe(500);
      expect((await tokenize(app)).statusCode).toBe(500);
      expect((await tokenize(app)).json()).toEqual(CARD_LIMIT);
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      send.mockRestore();
      await app.close();
    }
  });

  it.each(['insert', 'session'])(
    'continues PAN cleanup if CVV removal fails after %s failure',
    async (failure) => {
      const cvv = new InMemoryCvvStore();
      const { app, store, vault } = await buildTestApp(undefined, undefined, {
        ...oneCard,
        options: { cvv },
      });
      if (failure === 'insert') vi.spyOn(store, 'insertCard').mockRejectedValueOnce(new Error());
      else vi.spyOn(cvv, 'put').mockRejectedValueOnce(new Error());
      const remove = vi.spyOn(vault, 'delete').mockRejectedValueOnce(new Error());
      const log = vi.spyOn(app.log, 'error');
      expect((await tokenize(app)).statusCode).toBe(500);
      expect(remove).toHaveBeenCalledTimes(failure === 'insert' ? 3 : 2);
      const [held] = await store.listCardReservations(TENANT_ID);
      expect(log).toHaveBeenCalledWith(
        { tenantId: TENANT_ID, cardId: held?.id },
        'card_cleanup_failed',
      );
      expect((await tokenize(app)).json()).toEqual(CARD_LIMIT);
    },
  );

  it('reports an unconfirmed CVV without logging its value and still removes the PAN', async () => {
    const { app, vault, store } = await buildTestApp(undefined, undefined, oneCard);
    vi.spyOn(vault, 'store')
      .mockResolvedValueOnce({ vaultRef: 'pan-ref' })
      .mockRejectedValueOnce(new UnconfirmedVaultWrite());
    const log = vi.spyOn(app.log, 'error');
    const remove = vi.spyOn(vault, 'delete');
    expect((await tokenize(app)).statusCode).toBe(500);
    const [held] = await store.listCardReservations(TENANT_ID);
    expect(log).toHaveBeenCalledWith(
      { tenantId: TENANT_ID, cardId: held?.id, classification: 'cvv' },
      'card_storage_unconfirmed',
    );
    expect(remove).toHaveBeenCalledWith({ tenantId: TENANT_ID, vaultRef: 'pan-ref' });
    expect((await tokenize(app)).json()).toEqual(CARD_LIMIT);
  });

  it('flags an unconfirmed CVV update on an existing card without reserving another slot', async () => {
    const { app, service, store, vault } = await buildTestApp(undefined, undefined, oneCard);
    const { paymentMethod } = (await tokenize(app, { cvv: undefined })).json<TokenizeResponse>();
    const cardId = paymentMethod.id;
    vi.spyOn(vault, 'store').mockRejectedValueOnce(new UnconfirmedVaultWrite());
    const log = vi.spyOn(app.log, 'error');
    await expect(service.submitCvv(TENANT_ID, USER_ID, cardId, '123')).rejects.toBeInstanceOf(
      UnconfirmedVaultWrite,
    );
    expect(log).toHaveBeenCalledWith(
      { tenantId: TENANT_ID, cardId, classification: 'cvv' },
      'card_storage_unconfirmed',
    );
    expect(await store.listCardReservations(TENANT_ID)).toEqual([]);
  });

  it.each([true, false])(
    'reports a lost reservation reply and attempts cleanup (available: %s)',
    async (available) => {
      const { app, store, vault } = await buildTestApp(undefined, undefined, oneCard);
      const reserve = store.reserveCard.bind(store);
      const start = vi.spyOn(store, 'reserveCard').mockImplementationOnce(async (slot, limits) => {
        await reserve(slot, limits);
        throw new Error('lost reservation reply');
      });
      if (!available) vi.spyOn(store, 'releaseCardReservation').mockRejectedValueOnce(new Error());
      const save = vi.spyOn(vault, 'store');
      const log = vi.spyOn(app.log, 'error');
      expect((await tokenize(app)).statusCode).toBe(500);
      expect(save).not.toHaveBeenCalled();
      const cardId = start.mock.calls[0]?.[0].id;
      const context = { tenantId: TENANT_ID, cardId };
      expect(log).toHaveBeenCalledWith(context, 'card_reservation_unconfirmed');
      if (available) {
        expect(await store.listCardReservations(TENANT_ID)).toEqual([]);
        expect((await tokenize(app)).statusCode).toBe(200);
      } else {
        expect(log).toHaveBeenCalledWith(context, 'card_cleanup_failed');
        expect(await store.listCardReservations(TENANT_ID)).toMatchObject([{ id: cardId }]);
      }
    },
  );

  it('keeps the saved card after a lost commit acknowledgement', async () => {
    const { app, store, vault } = await buildTestApp(undefined, undefined, oneCard);
    const insert = store.insertCard.bind(store);
    vi.spyOn(store, 'insertCard').mockImplementationOnce(async (card) => {
      await insert(card);
      throw new Error('lost connection');
    });
    const remove = vi.spyOn(vault, 'delete');
    expect((await tokenize(app)).statusCode).toBe(200);
    expect(remove).not.toHaveBeenCalled();
    expect(await listCards(app)).toMatchObject([{ isDefault: true, isCvvValid: true }]);
    expect((await tokenize(app)).json()).toEqual(CARD_LIMIT);
  });

  it('charges rejected card details but excludes requests that fail schema validation', async () => {
    const { app, vault } = await buildTestApp(undefined, undefined, {
      env: { LOCKBOX_TENANT_TOKENIZATION_ATTEMPTS_PER_MINUTE: '2' },
    });
    const save = vi.spyOn(vault, 'store');
    expect((await tokenize(app, { card_number: '' })).statusCode).toBe(400);
    expect((await tokenize(app, { card_number: '4242424242424241' })).statusCode).toBe(400);
    expect((await tokenize(app, { card_exp: '01/20' })).statusCode).toBe(400);
    const limited = await tokenize(app);
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect(save).not.toHaveBeenCalled();
  });

  it('shares a configured tokenization budget across replicas, users and keys, scoped to the tenant', async () => {
    const redis = new RedisMock();
    const options = {
      env: { LOCKBOX_TENANT_TOKENIZATION_ATTEMPTS_PER_MINUTE: '101' },
      options: { rateLimitRedis: redis },
    };
    const first = await buildTestApp(undefined, undefined, options);
    const second = await buildTestApp(undefined, undefined, options);
    try {
      for (let user = 0; user < 5; user++) {
        const headers = await sessionHeaders(first.app, `user-${user}`);
        for (let i = 0; i < 20; i++) {
          expect((await tokenize(first.app, { cvv: undefined }, headers)).statusCode).toBe(200);
        }
      }
      expect((await tokenize(second.app)).statusCode).toBe(200);
      const save = vi.spyOn(second.vault, 'store');
      const limited = await tokenize(second.app);
      expect(limited.statusCode).toBe(429);
      expect(limited.json()).toEqual(TOO_MANY);
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      expect(save).not.toHaveBeenCalled();
      await second.store.insertApiKey({
        id: 'other-key',
        kind: 'secret',
        keyHash: hashSecret('sk_other'),
        tenantId: 'tenant-b',
        mode: 'test',
      });
      const other = { ...skHeaders, 'x-api-key': 'sk_other' };
      expect((await tokenize(second.app, {}, other)).statusCode).toBe(200);
    } finally {
      await first.app.close();
      await second.app.close();
      await redis.flushall();
    }
  });
});

describe('daily reveal cap for a tenant', () => {
  const CAP = { env: { LOCKBOX_REVEAL_DAILY_CAP: '3' } };

  function revealed(at: Date, overrides: Partial<AuditRecord> = {}): AuditRecord {
    return {
      tenantId: TENANT_ID,
      userId: 'some-user',
      mandateId: null,
      cardId: null,
      event: 'reveal_succeeded',
      outcome: 'success',
      at,
      ...overrides,
    };
  }

  async function seed(audit: InMemoryAuditStore, rows: AuditRecord[]): Promise<void> {
    for (const row of rows) await audit.record(row);
  }

  function eventsNamed(audit: InMemoryAuditStore, event: string): AuditRecord[] {
    return audit.events.filter((e) => e.event === event);
  }

  it('refuses a reveal token once the tenant has made that many reveals in the UTC day', async () => {
    const audit = new InMemoryAuditStore();
    const clock = makeClock();
    const { app, mandateId, cardId } = await setupRevealableCard(clock, audit, CAP);
    await seed(audit, [revealed(clock.now()), revealed(clock.now())]);
    expect((await requestRevealToken(app, mandateId)).statusCode).toBe(200);

    await seed(audit, [revealed(clock.now())]);
    const refused = await requestRevealToken(app, mandateId);

    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toEqual(TOO_MANY);
    expect(eventsNamed(audit, 'reveal_token_minted')).toHaveLength(1);
    expect(eventsNamed(audit, 'reveal_cap_reached')).toEqual([
      expect.objectContaining({
        tenantId: TENANT_ID,
        userId: USER_ID,
        mandateId,
        cardId: null,
        outcome: 'failure',
        reason: 'count=3,cap=3',
        actor: `key:${SECRET_KEY_ID}`,
        at: clock.now(),
      }),
    ]);
    expect(cardId).toEqual(expect.any(String));
  });

  it('counts the reveals since 00:00 UTC of the current day', async () => {
    const audit = new InMemoryAuditStore();
    const clock = makeClock(Date.UTC(2030, 0, 2, 0, 5, 0));
    const { app, mandateId } = await setupRevealableCard(clock, audit, CAP);
    const lastNight = new Date(Date.UTC(2030, 0, 1, 23, 59, 59, 999));
    const midnight = new Date(Date.UTC(2030, 0, 2, 0, 0, 0, 0));
    await seed(audit, [revealed(lastNight), revealed(lastNight), revealed(lastNight)]);
    await seed(audit, [revealed(midnight), revealed(midnight)]);
    expect((await requestRevealToken(app, mandateId)).statusCode).toBe(200);

    await seed(audit, [revealed(midnight)]);
    expect((await requestRevealToken(app, mandateId)).statusCode).toBe(429);
  });

  it('leaves another tenant’s reveals and failed reveals out of the count', async () => {
    const audit = new InMemoryAuditStore();
    const clock = makeClock();
    const { app, mandateId } = await setupRevealableCard(clock, audit, CAP);
    const now = clock.now();
    await seed(audit, [
      revealed(now, { tenantId: 'tenant-b' }),
      revealed(now, { tenantId: 'tenant-b' }),
      revealed(now, { tenantId: 'tenant-b' }),
      revealed(now, { event: 'reveal_failed', outcome: 'failure' }),
      revealed(now, { event: 'reveal_failed', outcome: 'failure' }),
      revealed(now, { event: 'reveal_failed', outcome: 'failure' }),
      revealed(now, { event: 'reveal_token_minted' }),
      revealed(now, { event: 'reveal_token_minted' }),
      revealed(now, { event: 'reveal_token_minted' }),
    ]);
    expect((await requestRevealToken(app, mandateId)).statusCode).toBe(200);
  });

  it('refuses at reveal, before anything is decrypted, when the cap was reached after the token was minted', async () => {
    const audit = new InMemoryAuditStore();
    const clock = makeClock();
    const { app, vault, mandateId, cardId } = await setupRevealableCard(clock, audit, CAP);
    const token = (await requestRevealToken(app, mandateId)).json<RequestRevealTokenResponse>()
      .reveal_token;
    await seed(audit, [revealed(clock.now()), revealed(clock.now()), revealed(clock.now())]);
    const decrypt = vi.spyOn(vault, 'reveal');

    const refused = await reveal(app, token);

    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toEqual(TOO_MANY);
    expect(decrypt).not.toHaveBeenCalled();
    expect(eventsNamed(audit, 'reveal_cap_reached')).toEqual([
      expect.objectContaining({
        tenantId: TENANT_ID,
        userId: USER_ID,
        presentedUserId: USER_ID,
        mandateId,
        cardId,
        outcome: 'failure',
        reason: 'count=3,cap=3',
      }),
    ]);
    expect(eventsNamed(audit, 'reveal_failed')).toEqual([
      expect.objectContaining({ tenantId: TENANT_ID, mandateId, cardId, reason: 'rate_limited' }),
    ]);
    // The token is spent all the same.
    expect((await reveal(app, token)).json()).toMatchObject({
      error: { code: 'reveal_token_consumed' },
    });
  });

  it('counts the reveals the tenant really makes', async () => {
    const audit = new InMemoryAuditStore();
    const { app, mandateId } = await setupRevealableCard(makeClock(), audit, {
      env: { LOCKBOX_REVEAL_DAILY_CAP: '1' },
    });
    const token = (await requestRevealToken(app, mandateId)).json<RequestRevealTokenResponse>()
      .reveal_token;
    expect((await reveal(app, token)).statusCode).toBe(200);

    const next = (await createMandate(app)).json<CreateMandateResponse>();
    expect((await requestRevealToken(app, next.mandate_id)).statusCode).toBe(429);
  });

  it('answers 503 to a reveal token request when the count cannot be read', async () => {
    const audit = new InMemoryAuditStore();
    const { app, mandateId } = await setupRevealableCard(makeClock(), audit, CAP);
    vi.spyOn(audit, 'countSince').mockRejectedValue(new Error('audit store unavailable'));

    const res = await requestRevealToken(app, mandateId);

    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual(UNAVAILABLE);
    expect(eventsNamed(audit, 'reveal_token_minted')).toEqual([]);
  });

  it('answers 503 to a reveal and decrypts nothing when the count cannot be read', async () => {
    const audit = new InMemoryAuditStore();
    const { app, vault, mandateId } = await setupRevealableCard(makeClock(), audit, CAP);
    const token = (await requestRevealToken(app, mandateId)).json<RequestRevealTokenResponse>()
      .reveal_token;
    vi.spyOn(audit, 'countSince').mockRejectedValue(new Error('audit store unavailable'));
    const decrypt = vi.spyOn(vault, 'reveal');

    const res = await reveal(app, token);

    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual(UNAVAILABLE);
    expect(decrypt).not.toHaveBeenCalled();
    expect(eventsNamed(audit, 'reveal_failed')).toEqual([
      expect.objectContaining({ reason: 'service_unavailable' }),
    ]);
    expect(eventsNamed(audit, 'reveal_succeeded')).toEqual([]);
  });
});
