import { type AuditStore, InMemoryAuditStore } from './audit/store.js';
import { hashSecret } from './auth/keys.js';
import { buildApp, type BuildAppOptions } from './app.js';
import { loadConfig } from './config.js';
import { InMemoryCvvStore } from './cvv/store.js';
import { InMemoryStore } from './store/memory.js';

export const SECRET_KEY = 'sk_test_secret';
export const PUBLIC_KEY = 'pk_test_public';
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

export async function buildTestApp(
  clock: TestClock = makeClock(),
  audit: AuditStore = new InMemoryAuditStore(),
  overrides: TestAppOverrides = {},
) {
  const config = loadConfig({
    NODE_ENV: 'test',
    LOCKBOX_VAULT_PROVIDER: 'envelope',
    LOCKBOX_KMS_KEY_ID: 'test',
    LOCKBOX_KMS_SECRET: 'test-secret',
    LOCKBOX_CVV_TTL_MINUTES: '60',
    LOCKBOX_REVEAL_TOKEN_TTL_SECONDS: '300',
    ...overrides.env,
  });

  const store = new InMemoryStore();
  const cvv = new InMemoryCvvStore();
  const built = await buildApp({
    config,
    store,
    cvv,
    audit,
    clock: clock.now,
    ...overrides.options,
  });

  await store.insertApiKey({
    id: 'k-secret',
    tenantId: TENANT_ID,
    kind: 'secret',
    keyHash: hashSecret(SECRET_KEY),
    mode: 'test',
  });
  await store.insertApiKey({
    id: 'k-public',
    tenantId: TENANT_ID,
    kind: 'public',
    keyHash: hashSecret(PUBLIC_KEY),
    mode: 'test',
  });

  return { ...built, audit, clock };
}
