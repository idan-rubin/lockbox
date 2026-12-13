import { afterEach, describe, expect, it, vi } from 'vitest';
import { hashSecret } from './auth/keys.js';
import type * as BackendsModule from './backends.js';
import type * as ConfigModule from './config.js';
import { InMemoryStore } from './store/memory.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER_TENANT = '22222222-2222-4222-8222-222222222222';
const PUBLIC_KEY = 'pk_live_1b2c3d4e5f60718293a4b5c6d7e8f901';
const SECRET_KEY = 'sk_live_fixture-9f3c1a7e-5b2d4086-9f3c';

const run = vi.hoisted((): { store: unknown; disposed: number } => ({
  store: undefined,
  disposed: 0,
}));

// seed.ts runs when it is imported. It gets the store this test prepared.
vi.mock('./config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ConfigModule>();
  return { ...actual, loadConfig: () => actual.loadConfig({ NODE_ENV: 'test' }) };
});
vi.mock('./backends.js', async (importOriginal) => {
  const actual = await importOriginal<typeof BackendsModule>();
  return {
    ...actual,
    createBackends: () =>
      Promise.resolve({
        store: run.store,
        dispose: () => {
          run.disposed += 1;
          return Promise.resolve();
        },
      }),
  };
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  // The next test runs seed.ts again.
  vi.resetModules();
  run.disposed = 0;
});

describe('the seed command, run again for a tenant it seeded before', () => {
  it('ends successfully and says which key stays revoked, without printing a key', async () => {
    const store = new InMemoryStore();
    await store.insertApiKey({
      id: 'k-public',
      tenantId: TENANT,
      kind: 'public',
      keyHash: hashSecret(PUBLIC_KEY),
      mode: 'live',
    });
    await store.insertApiKey({
      id: 'k-secret',
      tenantId: TENANT,
      kind: 'secret',
      keyHash: hashSecret(SECRET_KEY),
      mode: 'live',
    });
    const revokedAt = new Date('2030-01-01T00:00:00.000Z');
    await store.revokeApiKey('k-secret', revokedAt);
    run.store = store;

    vi.stubEnv(
      'LOCKBOX_SEED',
      JSON.stringify([{ tenantId: TENANT, publicKey: PUBLIC_KEY, secretKey: SECRET_KEY }]),
    );
    const out = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    await import('./seed.js');
    await vi.waitFor(() => expect(run.disposed).toBe(1));

    expect(out.mock.calls).toEqual([[`seeded 1 tenant(s): ${TENANT}`]]);
    expect(err.mock.calls).toEqual([
      [`tenant ${TENANT}: the secret key was already stored and is revoked; it stays revoked`],
    ]);
    expect(exit).not.toHaveBeenCalled();
    expect((await store.findApiKeyById('k-secret'))?.revokedAt).toEqual(revokedAt);
    expect(await store.listApiKeys(TENANT)).toHaveLength(2);
  });

  it('ends with exit code 1, after it let go of the store, when a key is stored for another tenant', async () => {
    const store = new InMemoryStore();
    await store.insertApiKey({
      id: 'k-elsewhere',
      tenantId: OTHER_TENANT,
      kind: 'secret',
      keyHash: hashSecret(SECRET_KEY),
      mode: 'live',
    });
    run.store = store;

    vi.stubEnv(
      'LOCKBOX_SEED',
      JSON.stringify([{ tenantId: TENANT, publicKey: PUBLIC_KEY, secretKey: SECRET_KEY }]),
    );
    const out = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const disposedAtExit: number[] = [];
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      disposedAtExit.push(run.disposed);
      return undefined as never;
    });

    await import('./seed.js');
    await vi.waitFor(() => expect(exit).toHaveBeenCalled());

    expect(exit.mock.calls).toEqual([[1]]);
    expect(disposedAtExit).toEqual([1]);
    expect(out).not.toHaveBeenCalled();
    expect(err.mock.calls).toEqual([
      [
        `tenant ${TENANT}: the secret key is already stored for another tenant; ` +
          'the seed stored nothing for it',
      ],
    ]);
    expect(await store.findApiKeyById('k-elsewhere')).toMatchObject({ tenantId: OTHER_TENANT });
    expect((await store.listApiKeys(TENANT)).map((key) => key.kind)).toEqual(['public']);
  });
});
