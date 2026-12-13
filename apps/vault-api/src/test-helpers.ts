import {
  type CreateMandateResponse,
  type CreateSessionResponse,
  LockboxHeaders,
  type TokenizeResponse,
} from '@lockbox/types';
import type { LightMyRequestResponse } from 'fastify';
import {
  type AuditEvent,
  type AuditRecord,
  type AuditStore,
  InMemoryAuditStore,
} from './audit/store.js';
import { hashSecret } from './auth/keys.js';
import { buildApp, type BuildAppOptions } from './app.js';
import { type Config, loadConfig } from './config.js';
import { InMemoryCvvStore } from './cvv/store.js';
import { InMemoryStore } from './store/memory.js';

export const SECRET_KEY = 'sk_test_secret';
export const PUBLIC_KEY = 'pk_test_public';
export const SECRET_KEY_ID = 'k-secret';
export const PUBLIC_KEY_ID = 'k-public';
export const TENANT_ID = 'tenant-a';
export const USER_ID = 'user-1';

export interface TestClock {
  now: () => Date;
  advanceMinutes: (minutes: number) => void;
  advanceSeconds: (seconds: number) => void;
}

export function makeClock(startMs = Date.UTC(2030, 0, 1, 12, 0, 0)): TestClock {
  let ms = startMs;
  return {
    now: () => new Date(ms),
    advanceMinutes: (minutes) => {
      ms += minutes * 60_000;
    },
    advanceSeconds: (seconds) => {
      ms += seconds * 1_000;
    },
  };
}

export interface TestAppOverrides {
  env?: NodeJS.ProcessEnv;
  options?: Partial<Omit<BuildAppOptions, 'config'>>;
}

/** The configuration the test apps run with. */
export function testConfig(env: NodeJS.ProcessEnv = {}): Config {
  return loadConfig({
    NODE_ENV: 'test',
    LOCKBOX_VAULT_PROVIDER: 'envelope',
    LOCKBOX_KMS_KEY_ID: 'test',
    LOCKBOX_KMS_SECRET: 'test-secret',
    LOCKBOX_CVV_TTL_MINUTES: '60',
    LOCKBOX_REVEAL_TOKEN_TTL_SECONDS: '300',
    ...env,
  });
}

export async function buildTestApp(
  clock: TestClock = makeClock(),
  audit: AuditStore = new InMemoryAuditStore(),
  overrides: TestAppOverrides = {},
) {
  const config = testConfig(overrides.env);

  const store = overrides.options?.store ?? new InMemoryStore();
  const cvv = new InMemoryCvvStore();
  const built = await buildApp({
    config,
    cvv,
    audit,
    clock: clock.now,
    ...overrides.options,
    store,
  });

  await store.insertApiKey({
    id: SECRET_KEY_ID,
    tenantId: TENANT_ID,
    kind: 'secret',
    keyHash: hashSecret(SECRET_KEY),
    mode: 'test',
  });
  await store.insertApiKey({
    id: PUBLIC_KEY_ID,
    tenantId: TENANT_ID,
    kind: 'public',
    keyHash: hashSecret(PUBLIC_KEY),
    mode: 'test',
  });

  // `audit` is the store the test handed in; `auditWrites` is the app's wrapper around it.
  return { ...built, audit, auditWrites: built.audit, clock };
}

export type TestApp = Awaited<ReturnType<typeof buildTestApp>>['app'];

export const skHeaders = { 'x-api-key': SECRET_KEY, 'x-user-id': USER_ID };

/** The header of a browser session, minted for the user the way a host backend mints one. */
export async function sessionHeaders(
  app: TestApp,
  userId: string = USER_ID,
): Promise<Record<string, string>> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v2/session',
    headers: { ...skHeaders, 'x-user-id': userId },
  });
  if (res.statusCode !== 200) throw new Error(`session mint answered ${res.statusCode}`);
  return { [LockboxHeaders.Session]: res.json<CreateSessionResponse>().client_token };
}

export function tokenize(
  app: TestApp,
  overrides: Record<string, unknown> = {},
  headers: Record<string, string> = skHeaders,
): Promise<LightMyRequestResponse> {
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

export function createMandate(
  app: TestApp,
  overrides: Record<string, unknown> = {},
): Promise<LightMyRequestResponse> {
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
      ...overrides,
    },
  });
}

export function requestRevealToken(
  app: TestApp,
  mandateId: string,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: 'POST',
    url: '/api/v2/wallet/request_card_reveal_token',
    headers: skHeaders,
    payload: { mandate_id: mandateId },
  });
}

export function reveal(
  app: TestApp,
  token: string,
  remoteAddress?: string,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: 'GET',
    url: '/api/v2/wallet/reveal_card_details',
    headers: { authorization: `Bearer ${token}`, 'x-user-id': USER_ID },
    remoteAddress,
  });
}

/** An app with one saved card, its CVV still in its window, and a mandate to reveal against. */
export async function setupRevealableCard(
  clock: TestClock = makeClock(),
  audit: AuditStore = new InMemoryAuditStore(),
  overrides: TestAppOverrides = {},
) {
  const built = await buildTestApp(clock, audit, overrides);
  const tok = (await tokenize(built.app)).json<TokenizeResponse>();
  const mandate = (await createMandate(built.app)).json<CreateMandateResponse>();
  return { ...built, cardId: tok.paymentMethod.id, mandateId: mandate.mandate_id };
}

/** An audit store that refuses to write the events `refuses` picks and keeps the others. */
export class FailingAuditStore extends InMemoryAuditStore {
  constructor(private readonly refuses: (event: AuditEvent) => boolean = () => true) {
    super();
  }

  override record(record: AuditRecord, deliveryId?: string): Promise<void> {
    if (this.refuses(record.event)) return Promise.reject(new Error('audit store unavailable'));
    return super.record(record, deliveryId);
  }
}
