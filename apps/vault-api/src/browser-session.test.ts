import type { CreateSessionResponse, TokenizeResponse } from '@lockbox/types';
import type { LightMyRequestResponse } from 'fastify';
import { describe, expect, it } from 'vitest';
import { type AuditRecord, InMemoryAuditStore } from './audit/store.js';
import { SessionSigner } from './auth/session.js';
import { InMemoryStore } from './store/memory.js';
import type { ApiKeyRecord } from './store/types.js';
import {
  buildTestApp,
  makeClock,
  SECRET_KEY_ID,
  sessionHeaders,
  skHeaders,
  type TestApp,
  TENANT_ID,
  tokenize,
  USER_ID,
} from './test-helpers.js';

const SESSION_REQUIRED = {
  error: { code: 'unauthorized', message: 'A browser session is required' },
};
const INVALID_SESSION = { error: { code: 'unauthorized', message: 'Invalid or expired session' } };

function submitCvv(
  app: TestApp,
  cardId: string,
  headers: Record<string, string>,
  remoteAddress?: string,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: 'POST',
    url: '/api/iframe/cvv',
    headers,
    remoteAddress,
    payload: { cardId, cvv: '123' },
  });
}

function answer(res: LightMyRequestResponse) {
  return { status: res.statusCode, body: res.json<unknown>() };
}

function failureReasons(audit: InMemoryAuditStore): Array<AuditRecord['reason']> {
  return audit.events.filter((e) => e.event === 'auth_failed').map((e) => e.reason);
}

/** Counts the key lookups by hash of the requests it serves. */
class CountingStore extends InMemoryStore {
  byHash = 0;

  override findApiKeyByHash(keyHash: string): Promise<ApiKeyRecord | null> {
    this.byHash += 1;
    return super.findApiKeyByHash(keyHash);
  }
}

async function appWithCard() {
  const audit = new InMemoryAuditStore();
  const store = new CountingStore();
  const built = await buildTestApp(makeClock(), audit, { options: { store } });
  const saved = await tokenize(built.app, { cvv: undefined });
  const cardId = saved.json<TokenizeResponse>().paymentMethod.id;
  audit.events.length = 0;
  store.byHash = 0;
  return { ...built, audit, store, cardId };
}

describe('POST /api/iframe/cvv', () => {
  it('refuses the secret key and takes the same request from a browser session', async () => {
    const { app, audit, cardId } = await appWithCard();
    const session = await sessionHeaders(app);
    audit.events.length = 0;

    expect(answer(await submitCvv(app, cardId, skHeaders))).toEqual({
      status: 401,
      body: SESSION_REQUIRED,
    });
    expect(failureReasons(audit)).toEqual(['session_required']);
    expect(audit.events.filter((e) => e.event === 'cvv_submitted')).toEqual([]);

    expect((await submitCvv(app, cardId, session)).statusCode).toBe(200);
    expect(audit.events.filter((e) => e.event === 'cvv_submitted')).toEqual([
      expect.objectContaining({ cardId, outcome: 'success' }),
    ]);
    await app.close();
  });

  it('refuses a request that carries an API key next to a session', async () => {
    const { app, audit, cardId } = await appWithCard();
    const session = await sessionHeaders(app);
    audit.events.length = 0;

    const res = await submitCvv(app, cardId, { ...skHeaders, ...session });
    expect(answer(res)).toEqual({ status: 401, body: SESSION_REQUIRED });
    expect(failureReasons(audit)).toEqual(['session_required']);
    expect(audit.events.filter((e) => e.event === 'cvv_submitted')).toEqual([]);
    await app.close();
  });

  it('answers a key it does not know the same way and looks no key up', async () => {
    const { app, audit, store, cardId } = await appWithCard();
    const stored = await submitCvv(app, cardId, skHeaders);
    const unknown = await submitCvv(app, cardId, { 'x-api-key': 'sk_wrong', 'x-user-id': USER_ID });

    expect(answer(unknown)).toEqual(answer(stored));
    expect(answer(unknown)).toEqual({ status: 401, body: SESSION_REQUIRED });
    expect(failureReasons(audit)).toEqual(['session_required', 'session_required']);
    expect(store.byHash).toBe(0);
    await app.close();
  });

  it('counts a refused API key by the address it came from, not by its tenant', async () => {
    const { app, cardId } = await appWithCard();
    const first = await submitCvv(app, cardId, skHeaders, '203.0.113.40');
    const elsewhere = await submitCvv(app, cardId, skHeaders, '203.0.113.41');
    const again = await submitCvv(app, cardId, skHeaders, '203.0.113.40');

    expect([first, elsewhere, again].map((res) => res.statusCode)).toEqual([401, 401, 401]);
    expect(first.headers['x-ratelimit-remaining']).toBe('19');
    expect(elsewhere.headers['x-ratelimit-remaining']).toBe('19');
    expect(again.headers['x-ratelimit-remaining']).toBe('18');
    await app.close();
  });
});

describe('the other card form endpoints', () => {
  it('allows card deletion preflights only from configured checkout origins', async () => {
    const checkout = 'https://checkout.example.com';
    const { app } = await buildTestApp(undefined, undefined, {
      env: { LOCKBOX_FRAME_ANCESTORS: checkout },
    });
    const preflight = (origin: string) =>
      app.inject({
        method: 'OPTIONS',
        url: '/api/iframe/cards/00000000-0000-4000-8000-000000000001',
        headers: {
          origin,
          'access-control-request-method': 'DELETE',
          'access-control-request-headers': 'x-lockbox-session',
        },
      });
    try {
      const allowed = await preflight(checkout);
      expect(allowed.statusCode).toBe(204);
      expect(allowed.headers['access-control-allow-origin']).toBe(checkout);
      expect(allowed.headers['access-control-allow-methods']).toMatch(/\bDELETE\b/);
      expect(allowed.headers['access-control-allow-headers']).toContain('x-lockbox-session');

      const blocked = await preflight('https://unlisted.example.com');
      expect(blocked.headers['access-control-allow-origin']).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('still take the secret key', async () => {
    const { app, cardId } = await appWithCard();
    const responses = [
      await tokenize(app, { card_number: '5555555555554444' }),
      await app.inject({ method: 'GET', url: '/api/iframe/cards', headers: skHeaders }),
      await app.inject({
        method: 'POST',
        url: `/api/iframe/cards/${cardId}/default`,
        headers: skHeaders,
      }),
      await app.inject({
        method: 'DELETE',
        url: `/api/iframe/cards/${cardId}`,
        headers: skHeaders,
      }),
    ];
    expect(responses.map((res) => res.statusCode)).toEqual([200, 200, 200, 200]);
    await app.close();
  });
});

describe('a session token over HTTP', () => {
  const current = 'the-session-secret-in-use-since-the-rotation';
  const previous = 'the-session-secret-in-use-before-the-rotation';
  const env = { LOCKBOX_SESSION_SECRET: current, LOCKBOX_SESSION_PREVIOUS_SECRET: previous };
  const cards = (app: TestApp, token: string) =>
    app.inject({
      method: 'GET',
      url: '/api/iframe/cards',
      headers: { 'x-lockbox-session': token },
    });

  it('never confirms logout on a replica that cannot verify the new signer', async () => {
    const clock = makeClock();
    const old = await buildTestApp(clock, undefined, { env: { LOCKBOX_SESSION_SECRET: previous } });
    const next = await buildTestApp(clock, undefined, {
      env,
      options: { revocations: old.revocations },
    });
    const logout = (app: TestApp, token: string) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/session/revoke',
        headers: { 'x-lockbox-session': token },
      });
    try {
      const token = next.sessions.mint(TENANT_ID, USER_ID, SECRET_KEY_ID, 900, clock.now()).token;
      expect((await logout(old.app, token)).statusCode).toBe(401);
      expect((await cards(next.app, token)).statusCode).toBe(200);
      expect((await logout(next.app, token)).statusCode).toBe(200);
      expect((await cards(next.app, token)).statusCode).toBe(401);
      const original = old.sessions.mint(TENANT_ID, USER_ID, SECRET_KEY_ID, 900, clock.now()).token;
      expect((await logout(next.app, original)).statusCode).toBe(200);
      expect((await cards(old.app, original)).statusCode).toBe(401);
      clock.advanceMinutes(16);
      expect((await logout(next.app, token)).statusCode).toBe(200);
    } finally {
      await Promise.all([old.app.close(), next.app.close()]);
    }
  });

  it('carries only public identifiers and session claims in the signed payload', async () => {
    const { app, sessions, clock } = await buildTestApp();
    const res = await app.inject({ method: 'POST', url: '/api/v1/session', headers: skHeaders });
    const token = res.json<CreateSessionResponse>().client_token;
    const payload = Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8');
    expect(JSON.parse(payload)).toEqual({
      t: TENANT_ID,
      u: USER_ID,
      k: SECRET_KEY_ID,
      e: expect.any(Number) as number,
      i: expect.any(Number) as number,
      j: expect.any(String) as string,
    });
    expect(sessions.verify(token, clock.now())).toMatchObject({
      tenantId: TENANT_ID,
      userId: USER_ID,
      keyId: SECRET_KEY_ID,
    });
    await app.close();
  });

  it('is accepted when signed with the previous secret, and new ones are signed with the current', async () => {
    const audit = new InMemoryAuditStore();
    const { app, clock } = await buildTestApp(makeClock(), audit, { env });
    const mint = (secret: string) =>
      new SessionSigner(secret).mint(TENANT_ID, USER_ID, SECRET_KEY_ID, 900, clock.now()).token;

    expect((await cards(app, mint(previous))).statusCode).toBe(200);
    expect((await cards(app, mint(current))).statusCode).toBe(200);
    expect(answer(await cards(app, mint('a-secret-this-deployment-never-held')))).toEqual({
      status: 401,
      body: INVALID_SESSION,
    });
    expect(failureReasons(audit)).toEqual(['invalid_session']);

    const minted = await app.inject({ method: 'POST', url: '/api/v1/session', headers: skHeaders });
    const token = minted.json<CreateSessionResponse>().client_token;
    expect(new SessionSigner(current).verify(token, clock.now())).not.toBeNull();
    expect(new SessionSigner(previous).verify(token, clock.now())).toBeNull();
    await app.close();
  });
});
