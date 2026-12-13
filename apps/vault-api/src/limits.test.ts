import type {
  CreateMandateResponse,
  PaymentMethod,
  RequestRevealTokenResponse,
  TokenizeResponse,
} from '@lockbox/types';
import { describe, expect, it, vi } from 'vitest';
import { type AuditRecord, InMemoryAuditStore } from './audit/store.js';
import {
  buildTestApp,
  createMandate,
  makeClock,
  requestRevealToken,
  reveal,
  SECRET_KEY_ID,
  setupRevealableCard,
  skHeaders,
  TENANT_ID,
  type TestApp,
  tokenize,
  USER_ID,
} from './test-helpers.js';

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
