import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import type { CreateSessionResponse, RequestRevealTokenResponse } from '@lockbox/types';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import type { LightMyRequestResponse } from 'fastify';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { runKeyCommand } from './admin/keys.js';
import { buildApp } from './app.js';
import { type AuditRecord, InMemoryAuditStore } from './audit/store.js';
import { hashSecret } from './auth/keys.js';
import { hashRevealToken } from './auth/reveal-token.js';
import type { Database } from './db/client.js';
import * as schema from './db/schema.js';
import { InMemoryStore } from './store/memory.js';
import { PostgresStore } from './store/postgres.js';
import type { ApiKeyRecord } from './store/types.js';
import {
  buildTestApp,
  makeClock,
  requestRevealToken,
  reveal,
  SECRET_KEY,
  SECRET_KEY_ID,
  sessionHeaders,
  setupRevealableCard,
  skHeaders,
  type TestApp,
  TENANT_ID,
  testConfig,
  tokenize,
  USER_ID,
} from './test-helpers.js';

const INVALID_API_KEY = { error: { code: 'unauthorized', message: 'Invalid API key' } };
const INVALID_SESSION = { error: { code: 'unauthorized', message: 'Invalid or expired session' } };
const TENANT_NOT_ACTIVE = { error: { code: 'forbidden', message: 'Tenant is not active' } };
const REVEAL_TOKEN_EXPIRED = {
  error: { code: 'reveal_token_expired', message: 'Reveal token expired.' },
};
const CARDS = '/api/iframe/cards';

function listCards(
  app: TestApp,
  headers: Record<string, string> = skHeaders,
  remoteAddress?: string,
): Promise<LightMyRequestResponse> {
  return app.inject({ method: 'GET', url: CARDS, headers, remoteAddress });
}

function answer(res: LightMyRequestResponse) {
  return { status: res.statusCode, body: res.json<unknown>() };
}

function failureReasons(audit: InMemoryAuditStore): Array<AuditRecord['reason']> {
  return audit.events.filter((e) => e.event === 'auth_failed').map((e) => e.reason);
}

async function testApp() {
  const audit = new InMemoryAuditStore();
  const clock = makeClock();
  return { ...(await buildTestApp(clock, audit)), audit, clock };
}

describe('a secret API key over HTTP', () => {
  it('refuses a revoked key with the answer an unknown key gets', async () => {
    const { app, store, audit, clock } = await testApp();
    expect((await listCards(app)).statusCode).toBe(200);

    expect(await store.revokeApiKey(SECRET_KEY_ID, clock.now())).toBe(true);
    const revoked = await listCards(app);
    const unknown = await listCards(app, { 'x-api-key': 'sk_wrong', 'x-user-id': USER_ID });

    expect(answer(revoked)).toEqual({ status: 401, body: INVALID_API_KEY });
    expect(answer(unknown)).toEqual(answer(revoked));
    expect(failureReasons(audit)).toEqual(['revoked_api_key', 'invalid_api_key']);
    await app.close();
  });

  it('refuses a revoked key on the server-to-server endpoints as well', async () => {
    const { app, store, audit, clock } = await testApp();
    await store.revokeApiKey(SECRET_KEY_ID, clock.now());
    const res = await app.inject({ method: 'POST', url: '/api/v2/session', headers: skHeaders });
    expect(answer(res)).toEqual({ status: 401, body: INVALID_API_KEY });
    expect(failureReasons(audit)).toEqual(['revoked_api_key']);
    await app.close();
  });

  it('accepts a key until its expiry and refuses it from that moment on', async () => {
    const { app, store, audit, clock } = await testApp();
    const expiry = new Date(clock.now().getTime() + 3_600_000);
    expect(await store.setApiKeyExpiry(SECRET_KEY_ID, expiry)).toBe(true);

    clock.advanceSeconds(3599);
    expect((await listCards(app)).statusCode).toBe(200);
    clock.advanceSeconds(1);
    expect(answer(await listCards(app))).toEqual({ status: 401, body: INVALID_API_KEY });
    clock.advanceMinutes(600);
    expect(answer(await listCards(app))).toEqual({ status: 401, body: INVALID_API_KEY });
    expect(failureReasons(audit)).toEqual(['expired_api_key', 'expired_api_key']);
    await app.close();
  });

  it('accepts a key only from inside its address ranges', async () => {
    const { app, store, audit } = await testApp();
    const key = 'sk_test_a-key-with-address-ranges';
    await store.insertApiKey({
      id: 'k-ranged',
      tenantId: TENANT_ID,
      kind: 'secret',
      keyHash: hashSecret(key),
      mode: 'test',
      allowedCidrs: ['203.0.113.0/24', '2001:db8::/32'],
    });
    const headers = { 'x-api-key': key, 'x-user-id': USER_ID };

    for (const inside of ['203.0.113.9', '::ffff:203.0.113.9', '2001:db8::7']) {
      expect({ inside, status: (await listCards(app, headers, inside)).statusCode }).toEqual({
        inside,
        status: 200,
      });
    }
    for (const outside of ['198.51.100.1', '::ffff:198.51.100.1', '2001:db9::7', '127.0.0.1']) {
      expect({ outside, ...answer(await listCards(app, headers, outside)) }).toEqual({
        outside,
        status: 401,
        body: INVALID_API_KEY,
      });
    }
    expect(failureReasons(audit)).toEqual(Array.from({ length: 4 }, () => 'source_not_allowed'));
    // A key without ranges is accepted from anywhere.
    expect((await listCards(app, skHeaders, '198.51.100.1')).statusCode).toBe(200);
    await app.close();
  });

  it('refuses a key whose list of ranges is empty from every address', async () => {
    const { app, store, audit } = await testApp();
    const key = 'sk_test_a-key-that-allows-no-address';
    await store.insertApiKey({
      id: 'k-nowhere',
      tenantId: TENANT_ID,
      kind: 'secret',
      keyHash: hashSecret(key),
      mode: 'test',
      allowedCidrs: [],
    });
    const res = await listCards(app, { 'x-api-key': key, 'x-user-id': USER_ID });
    expect(answer(res)).toEqual({ status: 401, body: INVALID_API_KEY });
    expect(failureReasons(audit)).toEqual(['source_not_allowed']);
    await app.close();
  });

  it('refuses the key of a suspended tenant and accepts it again once the tenant is active', async () => {
    const { app, store, audit } = await testApp();
    expect(await store.setTenantStatus(TENANT_ID, 'suspended')).toBe(true);
    expect(answer(await listCards(app))).toEqual({ status: 403, body: TENANT_NOT_ACTIVE });
    const minted = await app.inject({ method: 'POST', url: '/api/v2/session', headers: skHeaders });
    expect(answer(minted)).toEqual({ status: 403, body: TENANT_NOT_ACTIVE });
    expect(failureReasons(audit)).toEqual(['tenant_not_active', 'tenant_not_active']);

    await store.setTenantStatus(TENANT_ID, 'active');
    expect((await listCards(app)).statusCode).toBe(200);
    await app.close();
  });

  it('tells a suspended tenant apart only for a key that is otherwise accepted', async () => {
    const { app, store, clock } = await testApp();
    await store.setTenantStatus(TENANT_ID, 'suspended');
    const unknown = await listCards(app, { 'x-api-key': 'sk_wrong', 'x-user-id': USER_ID });
    expect(answer(unknown)).toEqual({ status: 401, body: INVALID_API_KEY });
    await store.revokeApiKey(SECRET_KEY_ID, clock.now());
    expect(answer(await listCards(app))).toEqual({ status: 401, body: INVALID_API_KEY });
    await app.close();
  });

  it('answers a key used from outside its address ranges as an invalid key, also when its tenant is suspended', async () => {
    const { app, store, audit } = await testApp();
    const key = 'sk_test_a-key-with-address-ranges';
    await store.insertApiKey({
      id: 'k-ranged',
      tenantId: TENANT_ID,
      kind: 'secret',
      keyHash: hashSecret(key),
      mode: 'test',
      allowedCidrs: ['203.0.113.0/24'],
    });
    await store.setTenantStatus(TENANT_ID, 'suspended');
    const headers = { 'x-api-key': key, 'x-user-id': USER_ID };

    expect(answer(await listCards(app, headers, '198.51.100.1'))).toEqual({
      status: 401,
      body: INVALID_API_KEY,
    });
    // Only from inside its ranges does the key learn that the tenant is suspended.
    expect(answer(await listCards(app, headers, '203.0.113.9'))).toEqual({
      status: 403,
      body: TENANT_NOT_ACTIVE,
    });
    expect(failureReasons(audit)).toEqual(['source_not_allowed', 'tenant_not_active']);
    await app.close();
  });

  it('charges the requests of a suspended tenant to the address they come from', async () => {
    const { app, store } = await testApp();
    await store.setTenantStatus(TENANT_ID, 'suspended');
    const first = await listCards(app, skHeaders, '203.0.113.30');
    const second = await listCards(app, skHeaders, '203.0.113.30');
    expect([first.statusCode, second.statusCode]).toEqual([403, 403]);
    expect(first.headers['x-ratelimit-remaining']).toBe('99');
    expect(second.headers['x-ratelimit-remaining']).toBe('98');
    await app.close();
  });
});

describe('a tenant without a row over HTTP', () => {
  const db = drizzle(new PGlite(), { schema });
  const store = new PostgresStore(db as unknown as Database);

  beforeAll(async () => {
    await migrate(db, { migrationsFolder: 'drizzle' });
  });

  it('refuses its key, and accepts it once the tenant has a row', async () => {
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
    expect((await listCards(app)).statusCode).toBe(200);

    await db.delete(schema.tenants).where(eq(schema.tenants.id, tenantId));
    expect(await store.getTenantStatus(tenantId)).toBeNull();
    expect(answer(await listCards(app))).toEqual({ status: 403, body: TENANT_NOT_ACTIVE });
    expect(failureReasons(audit)).toEqual(['tenant_not_active']);

    await store.ensureTenant(tenantId, 'a tenant');
    expect((await listCards(app)).statusCode).toBe(200);
    await app.close();
  });
});

describe('a session over HTTP, after its key or tenant changed', () => {
  it('stops working at the next request once the key that minted it is revoked', async () => {
    const { app, store, audit, clock } = await testApp();
    const session = await sessionHeaders(app);
    expect((await listCards(app, session)).statusCode).toBe(200);

    await store.revokeApiKey(SECRET_KEY_ID, clock.now());
    expect(answer(await listCards(app, session))).toEqual({ status: 401, body: INVALID_SESSION });
    expect(answer(await tokenize(app, {}, session))).toEqual({
      status: 401,
      body: INVALID_SESSION,
    });
    expect(failureReasons(audit)).toEqual(['session_key_inactive', 'session_key_inactive']);
    await app.close();
  });

  it('stops working once the key that minted it has expired', async () => {
    const { app, store, audit, clock } = await testApp();
    const session = await sessionHeaders(app);
    await store.setApiKeyExpiry(SECRET_KEY_ID, new Date(clock.now().getTime() + 60_000));

    clock.advanceSeconds(59);
    expect((await listCards(app, session)).statusCode).toBe(200);
    clock.advanceSeconds(1);
    expect(answer(await listCards(app, session))).toEqual({ status: 401, body: INVALID_SESSION });
    expect(failureReasons(audit)).toEqual(['session_key_inactive']);
    await app.close();
  });

  it('stops working at the next request once its tenant is suspended', async () => {
    const { app, store, audit } = await testApp();
    const session = await sessionHeaders(app);
    expect((await listCards(app, session)).statusCode).toBe(200);

    await store.setTenantStatus(TENANT_ID, 'suspended');
    expect(answer(await listCards(app, session))).toEqual({
      status: 403,
      body: TENANT_NOT_ACTIVE,
    });
    expect(failureReasons(audit)).toEqual(['tenant_not_active']);

    await store.setTenantStatus(TENANT_ID, 'active');
    expect((await listCards(app, session)).statusCode).toBe(200);
    await app.close();
  });

  it('refuses a session that names no stored secret key of its own tenant', async () => {
    const { app, store, sessions, audit, clock } = await testApp();
    const other = 'sk_test_the-key-of-another-tenant';
    await store.insertApiKey({
      id: 'k-other',
      tenantId: 'tenant-b',
      kind: 'secret',
      keyHash: hashSecret(other),
      mode: 'test',
    });
    const minted = (keyId: string) => ({
      'x-lockbox-session': sessions.mint(TENANT_ID, USER_ID, keyId, 900, clock.now()).token,
    });

    expect((await listCards(app, minted(SECRET_KEY_ID))).statusCode).toBe(200);
    for (const keyId of ['k-other', 'k-public', 'no-such-key']) {
      expect({ keyId, ...answer(await listCards(app, minted(keyId))) }).toEqual({
        keyId,
        status: 401,
        body: INVALID_SESSION,
      });
    }
    expect(failureReasons(audit)).toEqual(Array.from({ length: 3 }, () => 'session_key_inactive'));
    await app.close();
  });

  it('does not hold a session to the address ranges of the key that minted it', async () => {
    const { app, store } = await testApp();
    const key = 'sk_test_a-key-with-address-ranges';
    await store.insertApiKey({
      id: 'k-ranged',
      tenantId: TENANT_ID,
      kind: 'secret',
      keyHash: hashSecret(key),
      mode: 'test',
      allowedCidrs: ['203.0.113.0/24'],
    });
    const minted = await app.inject({
      method: 'POST',
      url: '/api/v2/session',
      headers: { 'x-api-key': key, 'x-user-id': USER_ID },
      remoteAddress: '203.0.113.9',
    });
    expect(minted.statusCode).toBe(200);
    const session = { 'x-lockbox-session': minted.json<CreateSessionResponse>().client_token };
    expect((await listCards(app, session, '198.51.100.1')).statusCode).toBe(200);
    await app.close();
  });
});

describe('a reveal token over HTTP, after the key that asked for it is revoked', () => {
  it('refuses a mint when revocation commits between authentication and insertion', async () => {
    const audit = new InMemoryAuditStore();
    const { app, store, mandateId, clock } = await setupRevealableCard(makeClock(), audit);
    const insert = store.insertRevealToken.bind(store);
    const save = vi.spyOn(store, 'insertRevealToken').mockImplementationOnce(async (token) => {
      await store.applyAdminChange(
        { event: 'api_key_revoked', keyId: SECRET_KEY_ID, expireTokens: true },
        clock.now(),
      );
      return insert(token, clock.now);
    });

    const response = await requestRevealToken(app, mandateId);
    await app.close();
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual(INVALID_API_KEY);
    expect(save).toHaveBeenCalledOnce();
    expect(await store.getRevealToken(save.mock.calls[0]![0].tokenHash)).toBeNull();
    expect(audit.events.some((event) => event.event === 'reveal_token_minted')).toBe(false);
    expect(failureReasons(audit)).toEqual(['revoked_api_key']);
  });

  it('checks the issuing key at redemption even without a tenant-wide sweep', async () => {
    const { app, store, mandateId, clock } = await setupRevealableCard();
    const { reveal_token } = (
      await requestRevealToken(app, mandateId)
    ).json<RequestRevealTokenResponse>();
    await store.revokeApiKey(SECRET_KEY_ID, clock.now());
    const response = await reveal(app, reveal_token);
    await app.close();
    expect(response.statusCode).toBe(401);
    expect(await store.getRevealToken(hashRevealToken(reveal_token))).toMatchObject({
      keyId: SECRET_KEY_ID,
      consumedAt: null,
    });
  });

  it('is refused with the answer an expired token gets', async () => {
    const audit = new InMemoryAuditStore();
    const clock = makeClock();
    const { app, store, mandateId } = await setupRevealableCard(clock, audit);
    const mint = async () =>
      (await requestRevealToken(app, mandateId)).json<RequestRevealTokenResponse>().reveal_token;

    const lapsed = await mint();
    clock.advanceSeconds(300);
    const expired = await reveal(app, lapsed);
    expect(answer(expired)).toEqual({ status: 401, body: REVEAL_TOKEN_EXPIRED });

    const token = await mint();
    clock.advanceSeconds(1);
    const out: string[] = [];
    const err: string[] = [];
    const code = await runKeyCommand(
      { command: 'revoke-key', keyId: SECRET_KEY_ID },
      {
        store,
        audit,
        now: clock.now,
        out: (line) => out.push(line),
        err: (line) => err.push(line),
      },
    );
    expect({ code, err, lines: out.length }).toEqual({ code: 0, err: [], lines: 1 });
    expect(JSON.parse(out[0] ?? 'null')).toMatchObject({ revealTokensEnded: 1 });

    expect(answer(await reveal(app, token))).toEqual(answer(expired));
    expect(await store.getRevealToken(hashRevealToken(token))).toMatchObject({
      expiresAt: clock.now(),
      consumedAt: null,
    });
    const refusals = audit.events.filter((e) => e.event === 'reveal_failed').map((e) => e.reason);
    expect(refusals).toEqual(['reveal_token_expired', 'reveal_token_expired']);
    await app.close();
  });
});

/** Counts the key lookups of the requests it serves. */
class CountingStore extends InMemoryStore {
  byHash = 0;
  byId = 0;

  override findApiKeyByHash(keyHash: string): Promise<ApiKeyRecord | null> {
    this.byHash += 1;
    return super.findApiKeyByHash(keyHash);
  }

  override findApiKeyById(id: string): Promise<ApiKeyRecord | null> {
    this.byId += 1;
    return super.findApiKeyById(id);
  }
}

describe('authentication of one request', () => {
  it('looks the key up once, for the rate limit and the route together', async () => {
    const store = new CountingStore();
    const { app } = await buildTestApp(makeClock(), new InMemoryAuditStore(), {
      options: { store },
    });
    const session = await sessionHeaders(app);
    store.byHash = 0;
    store.byId = 0;

    expect((await listCards(app)).statusCode).toBe(200);
    expect({ byHash: store.byHash, byId: store.byId }).toEqual({ byHash: 1, byId: 0 });

    expect((await listCards(app, session)).statusCode).toBe(200);
    expect({ byHash: store.byHash, byId: store.byId }).toEqual({ byHash: 1, byId: 1 });

    const cvv = await app.inject({
      method: 'POST',
      url: '/api/iframe/cvv',
      headers: session,
      payload: { cardId: randomUUID(), cvv: '123' },
    });
    expect(cvv.statusCode).toBe(404);
    expect({ byHash: store.byHash, byId: store.byId }).toEqual({ byHash: 1, byId: 2 });

    const minted = await app.inject({ method: 'POST', url: '/api/v2/session', headers: skHeaders });
    expect(minted.statusCode).toBe(200);
    expect({ byHash: store.byHash, byId: store.byId }).toEqual({ byHash: 2, byId: 2 });
    await app.close();
  });
});
