import type {
  ApiError,
  CreateMandateResponse,
  CreateSessionResponse,
  RequestRevealTokenResponse,
  TokenizeResponse,
} from '@lockbox/types';
import { describe, expect, it, vi } from 'vitest';
import { type AuditRecord, InMemoryAuditStore, tokenHashPrefix } from './audit/store.js';
import { hashSecret } from './auth/keys.js';
import { InMemoryCvvStore } from './cvv/store.js';
import {
  buildTestApp,
  createMandate,
  FailingAuditStore,
  makeClock,
  requestRevealToken,
  reveal,
  SECRET_KEY,
  SECRET_KEY_ID,
  setupRevealableCard,
  skHeaders,
  TENANT_ID,
  type TestApp,
  tokenize,
  USER_ID,
} from './test-helpers.js';

const PAN = '4242424242424242';

function eventsNamed(audit: InMemoryAuditStore, event: string): AuditRecord[] {
  return audit.events.filter((e) => e.event === event);
}

async function mintRevealToken(app: TestApp, mandateId: string): Promise<string> {
  return (await requestRevealToken(app, mandateId)).json<RequestRevealTokenResponse>().reveal_token;
}

async function mintSession(app: TestApp): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/api/v2/session', headers: skHeaders });
  return res.json<CreateSessionResponse>().client_token;
}

describe('audit trail: failed reveals', () => {
  it('records a reveal with an unknown token without a tenant and keeps the presented user', async () => {
    const audit = new InMemoryAuditStore();
    const { app } = await buildTestApp(makeClock(), audit);
    expect((await reveal(app, 'not-a-real-token')).statusCode).toBe(401);

    expect(audit.events).toHaveLength(1);
    expect(audit.events[0]).toMatchObject({
      event: 'reveal_failed',
      outcome: 'failure',
      reason: 'reveal_token_invalid',
      tenantId: null,
      userId: null,
      presentedUserId: USER_ID,
      mandateId: null,
      cardId: null,
      tokenHashPrefix: tokenHashPrefix(hashSecret('not-a-real-token')),
    });
    await app.close();
  });

  it('records the bound user and the presented user when another user presents a token', async () => {
    const audit = new InMemoryAuditStore();
    const { app, mandateId, cardId } = await setupRevealableCard(makeClock(), audit);
    const token = await mintRevealToken(app, mandateId);

    const res = await app.inject({
      method: 'GET',
      url: '/api/v2/wallet/reveal_card_details',
      headers: { authorization: `Bearer ${token}`, 'x-user-id': 'someone-else' },
    });
    expect(res.statusCode).toBe(401);

    expect(eventsNamed(audit, 'reveal_failed')).toEqual([
      expect.objectContaining({
        reason: 'reveal_token_invalid',
        tenantId: TENANT_ID,
        userId: USER_ID,
        presentedUserId: 'someone-else',
        mandateId,
        cardId,
      }),
    ]);
    await app.close();
  });

  it('records a stable code, never the error message, as the reason of a failed reveal', async () => {
    const audit = new InMemoryAuditStore();
    const { app, mandateId, vault } = await setupRevealableCard(makeClock(), audit);
    const token = await mintRevealToken(app, mandateId);
    vi.spyOn(vault, 'reveal').mockRejectedValue(new Error(`provider refused card ${PAN}`));

    expect((await reveal(app, token)).statusCode).toBe(500);

    expect(eventsNamed(audit, 'reveal_failed')).toEqual([
      expect.objectContaining({ reason: 'internal_error', tenantId: TENANT_ID, userId: USER_ID }),
    ]);
    expect(JSON.stringify(audit.events)).not.toContain(PAN);
    await app.close();
  });

  it('records a failed reveal once, not also as an authentication failure', async () => {
    const audit = new InMemoryAuditStore();
    const { app } = await buildTestApp(makeClock(), audit);
    await reveal(app, 'not-a-real-token');
    await reveal(app, 'not-a-real-token');
    expect(audit.events.map((e) => e.event)).toEqual(['reveal_failed', 'reveal_failed']);
    await app.close();
  });
});

class UndeletableCvvStore extends InMemoryCvvStore {
  override delete(): Promise<void> {
    return Promise.reject(new Error('cvv store unavailable'));
  }
}

describe('audit trail: a successful reveal fails closed', () => {
  it('returns 503 and no card data when the CVV session cannot be deleted', async () => {
    const audit = new InMemoryAuditStore();
    const { app, mandateId, cardId } = await setupRevealableCard(makeClock(), audit, {
      options: { cvv: new UndeletableCvvStore() },
    });
    const token = await mintRevealToken(app, mandateId);

    const res = await reveal(app, token);
    expect(res.statusCode).toBe(503);
    expect(res.json<ApiError>()).toEqual({
      error: { code: 'service_unavailable', message: 'Service temporarily unavailable.' },
    });
    expect(res.body).not.toContain(PAN);

    expect(eventsNamed(audit, 'reveal_succeeded')).toEqual([]);
    expect(eventsNamed(audit, 'reveal_failed')).toEqual([
      expect.objectContaining({
        reason: 'cvv_delete_failed',
        tenantId: TENANT_ID,
        userId: USER_ID,
        presentedUserId: USER_ID,
        mandateId,
        cardId,
      }),
    ]);
    await app.close();
  });

  it('returns 503 and no card data when the vault cannot delete the CVV', async () => {
    const audit = new InMemoryAuditStore();
    const { app, mandateId, vault } = await setupRevealableCard(makeClock(), audit);
    const token = await mintRevealToken(app, mandateId);
    vi.spyOn(vault, 'delete').mockRejectedValue(new Error('vault unavailable'));

    const res = await reveal(app, token);
    expect(res.statusCode).toBe(503);
    expect(res.json<ApiError>().error.code).toBe('service_unavailable');
    expect(res.body).not.toContain(PAN);
    expect(eventsNamed(audit, 'reveal_succeeded')).toEqual([]);
    expect(eventsNamed(audit, 'reveal_failed').map((e) => e.reason)).toEqual(['cvv_delete_failed']);
    await app.close();
  });

  it('leaves the mandate used and the token spent after a reveal that failed closed', async () => {
    const failing = new FailingAuditStore((event) => event === 'reveal_succeeded');
    const { app, mandateId } = await setupRevealableCard(makeClock(), failing);
    const token = await mintRevealToken(app, mandateId);
    expect((await reveal(app, token)).statusCode).toBe(503);

    const again = await reveal(app, token);
    expect(again.statusCode).toBe(401);
    expect(again.json<ApiError>().error.code).toBe('reveal_token_consumed');
    const remint = await requestRevealToken(app, mandateId);
    expect(remint.statusCode).toBe(409);
    expect(remint.json<ApiError>().error.code).toBe('mandate_already_used');
    await app.close();
  });
});

describe('audit trail: card, CVV, mandate and session changes', () => {
  it('records each change with the tenant, the user, who acted and where the request came from', async () => {
    const audit = new InMemoryAuditStore();
    const { app, sessions, clock } = await buildTestApp(makeClock(), audit);
    const remoteAddress = '203.0.113.20';

    const sessionRes = await app.inject({
      method: 'POST',
      url: '/api/v2/session',
      headers: skHeaders,
      remoteAddress,
    });
    const session = sessionRes.json<CreateSessionResponse>().client_token;
    const sessionHeaders = { 'x-lockbox-session': session };
    const first = (await tokenize(app, { cvv: undefined }, sessionHeaders)).json<TokenizeResponse>()
      .paymentMethod.id;
    const second = (await tokenize(app)).json<TokenizeResponse>().paymentMethod.id;
    await app.inject({
      method: 'POST',
      url: '/api/iframe/cvv',
      headers: sessionHeaders,
      payload: { cardId: first, cvv: '123' },
    });
    await app.inject({
      method: 'POST',
      url: `/api/iframe/cards/${second}/default`,
      headers: skHeaders,
    });
    const mandateId = (await createMandate(app, { card_id: second })).json<CreateMandateResponse>()
      .mandate_id;
    await app.inject({
      method: 'DELETE',
      url: `/api/iframe/cards/${first}`,
      headers: sessionHeaders,
    });
    await app.inject({ method: 'POST', url: '/api/v2/session/revoke', headers: sessionHeaders });

    const sessionPrefix = tokenHashPrefix(hashSecret(session));
    const sessionId = sessions.verify(session, clock.now())?.jti;
    expect(sessionId).toEqual(expect.any(String));
    const byKey = `key:${SECRET_KEY_ID}`;
    const bySession = `session:${sessionId}`;
    const who = { tenantId: TENANT_ID, userId: USER_ID, outcome: 'success' };
    expect(audit.events).toEqual([
      expect.objectContaining({
        ...who,
        event: 'session_minted',
        actor: byKey,
        tokenHashPrefix: sessionPrefix,
        requesterIp: remoteAddress,
      }),
      expect.objectContaining({ ...who, event: 'card_saved', actor: bySession, cardId: first }),
      expect.objectContaining({ ...who, event: 'card_saved', actor: byKey, cardId: second }),
      expect.objectContaining({ ...who, event: 'cvv_submitted', actor: byKey, cardId: second }),
      expect.objectContaining({ ...who, event: 'cvv_submitted', actor: bySession, cardId: first }),
      expect.objectContaining({
        ...who,
        event: 'card_default_set',
        actor: byKey,
        cardId: second,
      }),
      expect.objectContaining({
        ...who,
        event: 'mandate_created',
        actor: byKey,
        mandateId,
        cardId: second,
      }),
      expect.objectContaining({ ...who, event: 'card_deleted', actor: bySession, cardId: first }),
      expect.objectContaining({
        ...who,
        event: 'session_revoked',
        actor: bySession,
        tokenHashPrefix: sessionPrefix,
      }),
    ]);
    for (const event of audit.events) {
      expect(event.requesterIp).toEqual(expect.any(String));
      expect(event.requestId).toEqual(expect.any(String));
    }
    const trail = JSON.stringify(audit.events);
    expect(trail).not.toContain(PAN);
    expect(trail).not.toContain(session);
    await app.close();
  });

  it('records who minted a reveal token', async () => {
    const audit = new InMemoryAuditStore();
    const { app, mandateId } = await setupRevealableCard(makeClock(), audit);
    await mintRevealToken(app, mandateId);
    expect(eventsNamed(audit, 'reveal_token_minted')).toEqual([
      expect.objectContaining({
        tenantId: TENANT_ID,
        userId: USER_ID,
        actor: `key:${SECRET_KEY_ID}`,
        mandateId,
      }),
    ]);
    await app.close();
  });

  it('does not record a logout that revoked nothing', async () => {
    const audit = new InMemoryAuditStore();
    const { app } = await buildTestApp(makeClock(), audit);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v2/session/revoke',
      headers: { 'x-lockbox-session': 'not-a-session-token' },
    });
    expect(res.statusCode).toBe(200);
    expect(audit.events).toEqual([]);
    await app.close();
  });

  it('keeps serving these requests when their audit rows cannot be written, and counts the losses', async () => {
    const failing = new FailingAuditStore();
    const { app, auditWrites } = await buildTestApp(makeClock(), failing);

    const session = await mintSession(app);
    const sessionHeaders = { 'x-lockbox-session': session };
    const saved = await tokenize(app);
    expect(saved.statusCode).toBe(200);
    const cardId = saved.json<TokenizeResponse>().paymentMethod.id;
    const responses = [
      await app.inject({
        method: 'POST',
        url: '/api/iframe/cvv',
        headers: sessionHeaders,
        payload: { cardId, cvv: '123' },
      }),
      await app.inject({
        method: 'POST',
        url: `/api/iframe/cards/${cardId}/default`,
        headers: skHeaders,
      }),
      await createMandate(app),
    ];
    const mandateId = responses[2]?.json<CreateMandateResponse>().mandate_id ?? '';
    responses.push(
      await requestRevealToken(app, mandateId),
      await app.inject({
        method: 'DELETE',
        url: `/api/iframe/cards/${cardId}`,
        headers: skHeaders,
      }),
      await app.inject({ method: 'POST', url: '/api/v2/session/revoke', headers: sessionHeaders }),
    );

    expect(responses.map((res) => res.statusCode)).toEqual([200, 200, 200, 200, 200, 200]);
    expect(failing.events).toEqual([]);
    // session, card, its CVV at add-time, CVV, default, mandate, reveal token, delete, logout
    expect(auditWrites.failures).toBe(9);
    await app.close();
  });
});

describe('audit trail: authentication failures', () => {
  const mandatePayload = {
    product: 'Donation',
    price: 50,
    currency: 'USD',
    merchant: 'example.org',
    merchant_link: 'https://example.org',
    product_description: 'Monthly donation',
    mode: 'test',
  };

  it('records each failure with its reason and what the caller presented', async () => {
    const audit = new InMemoryAuditStore();
    const { app, sessions, clock } = await buildTestApp(makeClock(), audit);
    const mandateUrl = '/api/v2/mandate/create';
    const cardsUrl = '/api/iframe/cards';
    const revoked = sessions.mint(TENANT_ID, USER_ID, SECRET_KEY_ID, 900, clock.now()).token;
    await app.inject({
      method: 'POST',
      url: '/api/v2/session/revoke',
      headers: { 'x-lockbox-session': revoked },
    });
    audit.events.length = 0;

    const attempts = [
      await app.inject({ method: 'POST', url: mandateUrl, payload: mandatePayload }),
      await app.inject({
        method: 'POST',
        url: mandateUrl,
        headers: { 'x-user-id': USER_ID },
        payload: mandatePayload,
      }),
      await app.inject({
        method: 'POST',
        url: mandateUrl,
        headers: { 'x-api-key': 'sk_wrong', 'x-user-id': USER_ID },
        payload: mandatePayload,
      }),
      await app.inject({
        method: 'POST',
        url: mandateUrl,
        headers: { 'x-api-key': SECRET_KEY, 'x-user-id': 'u'.repeat(129) },
        payload: mandatePayload,
      }),
      await app.inject({ method: 'GET', url: cardsUrl }),
      await app.inject({
        method: 'GET',
        url: cardsUrl,
        headers: { 'x-lockbox-session': 'not-a-session-token' },
      }),
      await app.inject({ method: 'GET', url: cardsUrl, headers: { 'x-lockbox-session': revoked } }),
      await app.inject({
        method: 'GET',
        url: '/api/v2/wallet/reveal_card_details',
        headers: { authorization: 'Bearer some-reveal-token' },
      }),
      await app.inject({
        method: 'GET',
        url: '/api/v2/wallet/reveal_card_details',
        headers: { 'x-user-id': USER_ID },
      }),
    ];
    expect(attempts.map((res) => res.statusCode)).toEqual(attempts.map(() => 401));

    const failure = { event: 'auth_failed', outcome: 'failure', tenantId: null, userId: null };
    const prefix = (token: string) => tokenHashPrefix(hashSecret(token));
    expect(audit.events).toEqual([
      expect.objectContaining({
        ...failure,
        reason: 'missing_credentials',
        presentedUserId: null,
        tokenHashPrefix: null,
      }),
      expect.objectContaining({
        ...failure,
        reason: 'missing_credentials',
        presentedUserId: USER_ID,
      }),
      expect.objectContaining({ ...failure, reason: 'invalid_api_key', presentedUserId: USER_ID }),
      expect.objectContaining({ ...failure, reason: 'invalid_user_id', presentedUserId: null }),
      expect.objectContaining({ ...failure, reason: 'missing_credentials', tokenHashPrefix: null }),
      expect.objectContaining({
        ...failure,
        reason: 'invalid_session',
        tokenHashPrefix: prefix('not-a-session-token'),
      }),
      expect.objectContaining({
        ...failure,
        reason: 'session_revoked',
        tokenHashPrefix: prefix(revoked),
      }),
      expect.objectContaining({
        ...failure,
        reason: 'missing_credentials',
        presentedUserId: null,
        tokenHashPrefix: prefix('some-reveal-token'),
      }),
      expect.objectContaining({
        ...failure,
        reason: 'missing_credentials',
        presentedUserId: USER_ID,
        tokenHashPrefix: null,
      }),
    ]);
    for (const event of audit.events) {
      expect(event.requesterIp).toEqual(expect.any(String));
      expect(event.requestId).toEqual(expect.any(String));
      expect(event.mandateId).toBeNull();
      expect(event.cardId).toBeNull();
    }
    const trail = JSON.stringify(audit.events);
    expect(trail).not.toContain('sk_wrong');
    expect(trail).not.toContain(revoked);
    await app.close();
  });

  it('keeps the reason out of the response', async () => {
    const { app } = await buildTestApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v2/mandate/create',
      headers: { 'x-api-key': 'sk_wrong', 'x-user-id': USER_ID },
      payload: mandatePayload,
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: { code: 'unauthorized', message: 'Invalid API key' } });
    expect(res.body).not.toContain('invalid_api_key');
    await app.close();
  });

  it('writes at most 20 rows a minute for one client address and counts every failure', async () => {
    const audit = new InMemoryAuditStore();
    const clock = makeClock();
    const { app, authFailures } = await buildTestApp(clock, audit);
    const fail = (remoteAddress: string) =>
      app.inject({ method: 'GET', url: '/api/iframe/cards', remoteAddress });

    for (let i = 0; i < 25; i++) expect((await fail('203.0.113.7')).statusCode).toBe(401);
    expect(eventsNamed(audit, 'auth_failed')).toHaveLength(20);

    await fail('203.0.113.8');
    expect(eventsNamed(audit, 'auth_failed')).toHaveLength(21);
    expect(audit.events.at(-1)?.requesterIp).toBe('203.0.113.8');

    clock.advanceSeconds(59);
    await fail('203.0.113.7');
    expect(eventsNamed(audit, 'auth_failed')).toHaveLength(21);
    clock.advanceSeconds(1);
    await fail('203.0.113.7');
    expect(eventsNamed(audit, 'auth_failed')).toHaveLength(22);

    expect(authFailures.total).toBe(28);
    expect(authFailures.unrecorded).toBe(6);
    await app.close();
  });

  it('still answers 401 when the row of a failure cannot be written', async () => {
    const { app, auditWrites } = await buildTestApp(makeClock(), new FailingAuditStore());
    const res = await app.inject({ method: 'GET', url: '/api/iframe/cards' });
    expect(res.statusCode).toBe(401);
    expect(res.json<ApiError>().error.code).toBe('unauthorized');
    expect(auditWrites.failures).toBe(1);
    await app.close();
  });
});
