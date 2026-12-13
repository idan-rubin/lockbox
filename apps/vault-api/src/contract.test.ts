import type {
  ApiError,
  CreateMandateResponse,
  CreateSessionResponse,
  PaymentMethod,
  RequestRevealTokenResponse,
  RevealCardDetailsResponse,
  TokenizeResponse,
} from '@lockbox/types';
import type { Redis } from 'ioredis';
import RedisMock from 'ioredis-mock';
import { describe, expect, it } from 'vitest';
import { InMemoryAuditStore } from './audit/store.js';
import type { SessionRevocationStore } from './auth/session-revocation.js';
import {
  buildTestApp,
  makeClock,
  PUBLIC_KEY,
  SECRET_KEY,
  type TestClock,
  USER_ID,
} from './test-helpers.js';

type TestApp = Awaited<ReturnType<typeof buildTestApp>>['app'];

const skHeaders = { 'x-api-key': SECRET_KEY, 'x-user-id': USER_ID };

function tokenize(
  app: TestApp,
  overrides: Record<string, unknown> = {},
  headers: Record<string, string> = skHeaders,
) {
  return app.inject({
    method: 'POST',
    url: '/api/iframe/tokenize',
    headers,
    payload: {
      card_number: '4242424242424242',
      card_exp: '12/30',
      cvv: '123',
      card_holder: 'Jane Doe',
      email: 'jane@example.com',
      billing: { zip_code: '94105' },
      ...overrides,
    },
  });
}

function createMandate(app: TestApp) {
  return app.inject({
    method: 'POST',
    url: '/api/v2/mandate/create',
    headers: skHeaders,
    payload: {
      product: 'Donation',
      price: 50,
      currency: 'USD',
      merchant: 'example.org',
      merchant_link: 'https://example.org',
      product_description: 'Monthly donation',
      mode: 'test',
    },
  });
}

function requestRevealToken(app: TestApp, mandateId: string) {
  return app.inject({
    method: 'POST',
    url: '/api/v2/wallet/request_card_reveal_token',
    headers: skHeaders,
    payload: { mandate_id: mandateId },
  });
}

function reveal(app: TestApp, token: string, remoteAddress?: string) {
  return app.inject({
    method: 'GET',
    url: '/api/v2/wallet/reveal_card_details',
    headers: { authorization: `Bearer ${token}`, 'x-user-id': USER_ID },
    remoteAddress,
  });
}

async function setupRevealableCard(clock?: TestClock) {
  const built = await buildTestApp(clock ?? makeClock());
  const tok = (await tokenize(built.app)).json<TokenizeResponse>();
  const mandate = (await createMandate(built.app)).json<CreateMandateResponse>();
  return { ...built, cardId: tok.paymentMethod.id, mandateId: mandate.mandate_id };
}

describe('vault-api contract', () => {
  it('runs the full tokenize -> reveal round trip in the legacy wire shape', async () => {
    const { app, mandateId } = await setupRevealableCard();

    const tokenRes = await requestRevealToken(app, mandateId);
    expect(tokenRes.statusCode).toBe(200);
    const { reveal_token } = tokenRes.json<RequestRevealTokenResponse>();

    const revealRes = await reveal(app, reveal_token);
    expect(revealRes.statusCode).toBe(200);
    const card = revealRes.json<RevealCardDetailsResponse>();
    expect(card.card_number).toBe('4242424242424242');
    expect(card.card_exp).toBe('12/30');
    expect(card.card_cvv).toBe('123');
    expect(card.zip_code).toBe('94105');
    await app.close();
  });

  it('lists payment methods with CVV validity', async () => {
    const { app, cardId } = await setupRevealableCard();
    const res = await app.inject({
      method: 'GET',
      url: '/api/v2/wallet/payment-methods',
      headers: skHeaders,
    });
    expect(res.statusCode).toBe(200);
    const list = res.json<PaymentMethod[]>();
    expect(list).toHaveLength(1);
    expect(list[0]?.id).toBe(cardId);
    expect(list[0]?.isCvvValid).toBe(true);
    await app.close();
  });

  it('authorizes browser ops with a server-minted session and rejects the public key', async () => {
    const { app } = await buildTestApp();
    // The browser-exposable public key may no longer assert a user (IDOR fix).
    const rejected = await tokenize(app, {}, { 'x-public-key': PUBLIC_KEY, 'x-user-id': USER_ID });
    expect(rejected.statusCode).toBe(401);
    // A session minted by the secret key works.
    const session = (
      await app.inject({ method: 'POST', url: '/api/v2/session', headers: skHeaders })
    ).json<CreateSessionResponse>();
    const ok = await tokenize(app, {}, { 'x-lockbox-session': session.client_token });
    expect(ok.statusCode).toBe(200);
    await app.close();
  });

  it('returns 400 cvv_expired once the 60-minute window passes', async () => {
    const clock = makeClock();
    const { app, mandateId } = await setupRevealableCard(clock);
    clock.advanceMinutes(61);
    const res = await requestRevealToken(app, mandateId);
    expect(res.statusCode).toBe(400);
    expect(res.json<ApiError>().error.code).toBe('cvv_expired');
    await app.close();
  });

  it('rejects reusing a reveal token (single-use)', async () => {
    const { app, mandateId } = await setupRevealableCard();
    const { reveal_token } = (
      await requestRevealToken(app, mandateId)
    ).json<RequestRevealTokenResponse>();
    expect((await reveal(app, reveal_token)).statusCode).toBe(200);
    const second = await reveal(app, reveal_token);
    expect(second.statusCode).toBe(401);
    expect(second.json<ApiError>().error.code).toBe('reveal_token_consumed');
    await app.close();
  });

  it('rejects an expired reveal token', async () => {
    const clock = makeClock();
    const { app, mandateId } = await setupRevealableCard(clock);
    const { reveal_token } = (
      await requestRevealToken(app, mandateId)
    ).json<RequestRevealTokenResponse>();
    clock.advanceSeconds(301);
    const res = await reveal(app, reveal_token);
    expect(res.statusCode).toBe(401);
    expect(res.json<ApiError>().error.code).toBe('reveal_token_expired');
    await app.close();
  });

  it('crypto-shreds the card on delete', async () => {
    const { app, cardId, mandateId } = await setupRevealableCard();
    const del = await app.inject({
      method: 'DELETE',
      url: `/api/iframe/cards/${cardId}`,
      headers: skHeaders,
    });
    expect(del.statusCode).toBe(200);
    const list = (
      await app.inject({ method: 'GET', url: '/api/v2/wallet/payment-methods', headers: skHeaders })
    ).json<PaymentMethod[]>();
    expect(list).toHaveLength(0);
    // No default card remains, so a reveal-token request fails.
    expect((await requestRevealToken(app, mandateId)).statusCode).toBe(404);
    await app.close();
  });

  it('refuses to mint a reveal token with a public key', async () => {
    const { app, mandateId } = await setupRevealableCard();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v2/wallet/request_card_reveal_token',
      headers: { 'x-api-key': PUBLIC_KEY, 'x-user-id': USER_ID },
      payload: { mandate_id: mandateId },
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('rejects an invalid card number', async () => {
    const { app } = await buildTestApp();
    const res = await tokenize(app, { card_number: '4242424242424241' });
    expect(res.statusCode).toBe(400);
    expect(res.json<ApiError>().error.code).toBe('validation_error');
    await app.close();
  });

  it('rejects a non-http(s) merchant_link (stored-XSS guard)', async () => {
    const { app } = await buildTestApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v2/mandate/create',
      headers: skHeaders,
      payload: {
        product: 'P',
        price: 1,
        currency: 'USD',
        merchant: 'm',
        merchant_link: 'javascript:alert(document.cookie)',
        product_description: 'd',
        mode: 'test',
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<ApiError>().error.code).toBe('validation_error');
    await app.close();
  });

  it('returns a clean 400 (not 500) when the request body fails schema validation', async () => {
    const { app } = await buildTestApp();
    const res = await tokenize(app, { cvv: 'not-numeric' });
    expect(res.statusCode).toBe(400);
    expect(res.json<ApiError>().error.code).toBe('validation_error');
    await app.close();
  });

  it('rejects an expired card at tokenize', async () => {
    const { app } = await buildTestApp(makeClock());
    const res = await tokenize(app, { card_exp: '01/20' });
    expect(res.statusCode).toBe(400);
    expect(res.json<ApiError>().error.code).toBe('validation_error');
    await app.close();
  });

  it('writes an audit trail for reveal-token mint, success, and failure', async () => {
    const audit = new InMemoryAuditStore();
    const { app } = await buildTestApp(makeClock(), audit);
    await tokenize(app);
    const mandateId = (await createMandate(app)).json<CreateMandateResponse>().mandate_id;
    const { reveal_token } = (
      await requestRevealToken(app, mandateId)
    ).json<RequestRevealTokenResponse>();
    await reveal(app, reveal_token);
    await reveal(app, reveal_token); // reused -> failure

    const events = audit.events.map((e) => e.event);
    expect(events).toContain('reveal_token_minted');
    expect(events).toContain('reveal_succeeded');
    expect(events).toContain('reveal_failed');
    expect(JSON.stringify(audit.events)).not.toContain('4242424242424242');
    await app.close();
  });

  it('still returns the card when the success-audit write fails (best-effort audit)', async () => {
    const failing = {
      recordReveal: (r: { event: string }) =>
        r.event === 'reveal_succeeded'
          ? Promise.reject(new Error('audit down'))
          : Promise.resolve(),
    };
    const built = await buildTestApp(makeClock(), failing);
    (await tokenize(built.app)).json<TokenizeResponse>();
    const mandate = (await createMandate(built.app)).json<CreateMandateResponse>();
    const { reveal_token } = (
      await requestRevealToken(built.app, mandate.mandate_id)
    ).json<RequestRevealTokenResponse>();
    const res = await reveal(built.app, reveal_token);
    expect(res.statusCode).toBe(200);
    expect(res.json<RevealCardDetailsResponse>().card_number).toBe('4242424242424242');
    await built.app.close();
  });

  it('binds a mandate to a specific card and rejects an unknown card_id', async () => {
    const built = await buildTestApp();
    const tok = (await tokenize(built.app)).json<TokenizeResponse>();
    const bound = await built.app.inject({
      method: 'POST',
      url: '/api/v2/mandate/create',
      headers: skHeaders,
      payload: {
        product: 'P',
        price: 10,
        currency: 'USD',
        merchant: 'm',
        merchant_link: 'https://m.example',
        product_description: 'd',
        mode: 'test',
        card_id: tok.paymentMethod.id,
      },
    });
    expect(bound.statusCode).toBe(200);

    const unknown = await built.app.inject({
      method: 'POST',
      url: '/api/v2/mandate/create',
      headers: skHeaders,
      payload: {
        product: 'P',
        price: 10,
        currency: 'USD',
        merchant: 'm',
        merchant_link: 'https://m.example',
        product_description: 'd',
        mode: 'test',
        card_id: '11111111-1111-4111-8111-111111111111',
      },
    });
    expect(unknown.statusCode).toBe(404);
    await built.app.close();
  });

  it('makes a mandate single-use: a second reveal and re-mint are rejected', async () => {
    const { app, mandateId } = await setupRevealableCard();
    const tokenA = (await requestRevealToken(app, mandateId)).json<RequestRevealTokenResponse>()
      .reveal_token;
    const tokenB = (await requestRevealToken(app, mandateId)).json<RequestRevealTokenResponse>()
      .reveal_token;
    expect((await reveal(app, tokenA)).statusCode).toBe(200);
    const second = await reveal(app, tokenB);
    expect(second.statusCode).toBe(409);
    expect(second.json<ApiError>().error.code).toBe('mandate_already_used');
    const remint = await requestRevealToken(app, mandateId);
    expect(remint.statusCode).toBe(409);
    expect(remint.json<ApiError>().error.code).toBe('mandate_already_used');
    await app.close();
  });

  it('burns the transient CVV after a successful reveal', async () => {
    const { app, mandateId } = await setupRevealableCard();
    const token = (await requestRevealToken(app, mandateId)).json<RequestRevealTokenResponse>()
      .reveal_token;
    expect((await reveal(app, token)).statusCode).toBe(200);
    const list = (
      await app.inject({ method: 'GET', url: '/api/v2/wallet/payment-methods', headers: skHeaders })
    ).json<PaymentMethod[]>();
    expect(list[0]?.isCvvValid).toBe(false);
    await app.close();
  });

  it('marks reveal responses no-store', async () => {
    const { app, mandateId } = await setupRevealableCard();
    const token = (await requestRevealToken(app, mandateId)).json<RequestRevealTokenResponse>()
      .reveal_token;
    const res = await reveal(app, token);
    expect(res.headers['cache-control']).toBe('no-store');
    await app.close();
  });

  it('keeps logout idempotent without revoking an unrelated session', async () => {
    const { app } = await buildTestApp();
    const session = (
      await app.inject({ method: 'POST', url: '/api/v2/session', headers: skHeaders })
    ).json<CreateSessionResponse>();
    for (const headers of [{}, { 'x-lockbox-session': 'expired-client-token' }]) {
      const response = await app.inject({ method: 'POST', url: '/api/v2/session/revoke', headers });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ status: 'ok' });
    }
    expect(
      (await tokenize(app, {}, { 'x-lockbox-session': session.client_token })).statusCode,
    ).toBe(200);
    await app.close();
  });

  it('charges a reveal read to the same client IP with or without the host API key', async () => {
    const { app, mandateId } = await setupRevealableCard();
    const { reveal_token } = (
      await requestRevealToken(app, mandateId)
    ).json<RequestRevealTokenResponse>();
    const first = await app.inject({
      method: 'GET',
      url: '/api/v2/wallet/reveal_card_details',
      headers: { ...skHeaders, authorization: `Bearer ${reveal_token}` },
    });
    expect(first.statusCode).toBe(200);
    expect(first.headers['x-ratelimit-remaining']).toBe('9');
    const repeated = await reveal(app, reveal_token);
    expect(repeated.statusCode).toBe(401);
    expect(repeated.headers['x-ratelimit-remaining']).toBe('8');
    for (let i = 0; i < 8; i++) await reveal(app, reveal_token);
    const limited = await reveal(app, reveal_token);
    expect(limited.statusCode).toBe(429);
    expect(limited.json<ApiError>().error.code).toBe('rate_limited');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    await app.close();
  });

  it('does not let failed reveal attempts block a different reveal token', async () => {
    const { app, mandateId } = await setupRevealableCard();
    const { reveal_token } = (
      await requestRevealToken(app, mandateId)
    ).json<RequestRevealTokenResponse>();
    for (let i = 0; i < 10; i++) await reveal(app, 'not-a-real-token');
    expect((await reveal(app, 'not-a-real-token')).statusCode).toBe(429);
    expect((await reveal(app, reveal_token)).statusCode).toBe(200);
    await app.close();
  });

  it('counts one reveal token against one limit however its header is written', async () => {
    const { app } = await buildTestApp();
    for (let i = 0; i < 10; i++) await reveal(app, 'not-a-real-token');
    const reformatted = await app.inject({
      method: 'GET',
      url: '/api/v2/wallet/reveal_card_details',
      headers: { authorization: 'bearer   not-a-real-token', 'x-user-id': USER_ID },
    });
    expect(reformatted.statusCode).toBe(429);
    await app.close();
  });

  it('counts one reveal token separately for each client address', async () => {
    const { app } = await buildTestApp();
    for (let i = 0; i < 10; i++) await reveal(app, 'not-a-real-token', '203.0.113.7');
    expect((await reveal(app, 'not-a-real-token', '203.0.113.7')).statusCode).toBe(429);
    const elsewhere = await reveal(app, 'not-a-real-token', '203.0.113.8');
    expect(elsewhere.statusCode).toBe(401);
    expect(elsewhere.headers['x-ratelimit-remaining']).toBe('9');
    await app.close();
  });

  it('shares rate-limit counters across instances through Redis', async () => {
    const redis = new RedisMock();
    const overrides = { options: { rateLimitRedis: redis } };
    const first = await buildTestApp(makeClock(), new InMemoryAuditStore(), overrides);
    const second = await buildTestApp(makeClock(), new InMemoryAuditStore(), overrides);
    for (let i = 0; i < 10; i++) await reveal(first.app, 'not-a-real-token');
    const limited = await reveal(second.app, 'not-a-real-token');
    expect(limited.statusCode).toBe(429);
    await first.app.close();
    await second.app.close();
    await redis.flushall();
  });

  // With Redis the two early limiters share one store, so only their key prefixes keep the
  // 6000 credentialed requests a minute of an address out of its 100 public ones.
  it('does not charge credentialed requests to the public budget of the same address', async () => {
    const redis = new RedisMock();
    const { app } = await buildTestApp(makeClock(), new InMemoryAuditStore(), {
      options: { rateLimitRedis: redis },
    });
    const remoteAddress = '203.0.113.9';
    const mintSession = () =>
      app.inject({ method: 'POST', url: '/api/v2/session', headers: skHeaders, remoteAddress });
    for (let i = 0; i < 99; i++) await mintSession();
    expect((await mintSession()).statusCode).toBe(200);
    const unauthenticated = await app.inject({
      method: 'POST',
      url: '/api/v2/session/revoke',
      remoteAddress,
    });
    expect(unauthenticated.statusCode).toBe(200);
    await app.close();
    await redis.flushall();
  });

  it('refuses requests when the rate-limit store is down but keeps the liveness probe up', async () => {
    const unavailable = {
      defineCommand: () => undefined,
      rateLimit: (...args: unknown[]) => {
        const callback = args[args.length - 1] as (err: Error) => void;
        callback(new Error('rate-limit store unavailable'));
      },
    } as unknown as Redis;
    const { app } = await buildTestApp(makeClock(), new InMemoryAuditStore(), {
      options: { rateLimitRedis: unavailable },
    });
    expect((await reveal(app, 'not-a-real-token')).statusCode).toBe(500);
    expect((await app.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200);
    await app.close();
  });

  it('keeps separate browser-user limits and carries the budget across session renewal', async () => {
    const { app } = await buildTestApp();
    for (const [userId, remaining] of [
      ['alice', '99'],
      ['bob', '99'],
      ['alice', '98'],
    ] as const) {
      const session = (
        await app.inject({
          method: 'POST',
          url: '/api/v2/session',
          headers: { ...skHeaders, 'x-user-id': userId },
        })
      ).json<CreateSessionResponse>();
      const response = await app.inject({
        method: 'GET',
        url: '/api/v2/wallet/payment-methods',
        headers: { 'x-lockbox-session': session.client_token },
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers['x-ratelimit-remaining']).toBe(remaining);
    }
    await app.close();
  });

  it('charges a logged-out session separately from the same user after signing in again', async () => {
    const { app, sessions, clock } = await buildTestApp();
    const url = '/api/v2/wallet/payment-methods';
    const previous = {
      'x-lockbox-session': sessions.mint('tenant-a', USER_ID, 900, clock.now()).token,
    };
    const renewed = {
      'x-lockbox-session': sessions.mint('tenant-a', USER_ID, 900, clock.now()).token,
    };
    const first = await app.inject({ method: 'GET', url, headers: renewed });
    expect(first.headers['x-ratelimit-remaining']).toBe('99');
    await app.inject({ method: 'POST', url: '/api/v2/session/revoke', headers: previous });
    expect((await app.inject({ method: 'GET', url, headers: previous })).statusCode).toBe(401);
    const next = await app.inject({ method: 'GET', url, headers: renewed });
    expect(next.statusCode).toBe(200);
    expect(next.headers['x-ratelimit-remaining']).toBe('98');
    await app.close();
  });

  it('revokes a session token so it can no longer authorize browser ops', async () => {
    const { app } = await buildTestApp();
    const session = (
      await app.inject({ method: 'POST', url: '/api/v2/session', headers: skHeaders })
    ).json<CreateSessionResponse>();
    const sessionHeaders = { 'x-lockbox-session': session.client_token };
    expect((await tokenize(app, {}, sessionHeaders)).statusCode).toBe(200);
    const revoked = await app.inject({
      method: 'POST',
      url: '/api/v2/session/revoke',
      headers: sessionHeaders,
    });
    expect(revoked.statusCode).toBe(200);
    expect((await tokenize(app, {}, sessionHeaders)).statusCode).toBe(401);
    await app.close();
  });

  it('refuses a session when its revocation status cannot be read', async () => {
    const revocations: SessionRevocationStore = {
      revoke: () => Promise.resolve(),
      isRevoked: () => Promise.reject(new Error('revocation store unavailable')),
    };
    const { app } = await buildTestApp(makeClock(), new InMemoryAuditStore(), {
      options: { revocations },
    });
    const session = (
      await app.inject({ method: 'POST', url: '/api/v2/session', headers: skHeaders })
    ).json<CreateSessionResponse>();
    const refused = await tokenize(app, {}, { 'x-lockbox-session': session.client_token });
    expect(refused.statusCode).toBe(503);
    expect(refused.json<ApiError>().error.code).toBe('service_unavailable');
    expect((await tokenize(app)).statusCode).toBe(200);
    await app.close();
  });

  it('rejects an oversized x-user-id', async () => {
    const { app } = await buildTestApp();
    const res = await tokenize(app, {}, { 'x-api-key': SECRET_KEY, 'x-user-id': 'u'.repeat(129) });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('rejects non-uuid path/body ids with 400', async () => {
    const { app } = await buildTestApp();
    const del = await app.inject({
      method: 'DELETE',
      url: '/api/iframe/cards/not-a-uuid',
      headers: skHeaders,
    });
    expect(del.statusCode).toBe(400);
    const tok = await app.inject({
      method: 'POST',
      url: '/api/v2/wallet/request_card_reveal_token',
      headers: skHeaders,
      payload: { mandate_id: 'not-a-uuid' },
    });
    expect(tok.statusCode).toBe(400);
    await app.close();
  });
});
