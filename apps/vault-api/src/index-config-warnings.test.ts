import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as ConfigModule from './config.js';

const started = vi.hoisted(() => {
  const env: NodeJS.ProcessEnv = {};
  return {
    env,
    warn: vi.fn(),
    migrate: vi.fn(() => Promise.resolve()),
    listen: vi.fn(() => Promise.resolve()),
  };
});

// index.ts starts the server when it is imported. These stand in for what it would start.
vi.mock('./config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ConfigModule>();
  return { ...actual, loadConfig: () => actual.loadConfig(started.env) };
});
vi.mock('./backends.js', () => ({
  createBackends: () =>
    Promise.resolve({ migrateCardMetadata: started.migrate, dispose: () => Promise.resolve() }),
  seedApiKeys: () => Promise.resolve(),
}));
vi.mock('./app.js', () => ({
  buildApp: () =>
    Promise.resolve({
      app: {
        log: { warn: started.warn, info: vi.fn() },
        listen: started.listen,
        close: () => Promise.resolve(),
      },
    }),
}));

const SIGNALS = ['SIGINT', 'SIGTERM'] as const;
const listenersBefore = SIGNALS.map((signal) => process.listeners(signal));

afterEach(() => {
  SIGNALS.forEach((signal, index) => {
    for (const listener of process.listeners(signal)) {
      if (!listenersBefore[index]?.includes(listener)) process.off(signal, listener);
    }
  });
});

describe('the server entry point', () => {
  it('logs each configuration warning once at start', async () => {
    started.env = {
      NODE_ENV: 'production',
      DATABASE_URL: 'postgres://u:p@db:5432/lockbox?sslmode=verify-full',
      REDIS_URL: 'rediss://:p@cache:6379',
      LOCKBOX_SESSION_SECRET: 'a-sufficiently-random-session-secret',
      LOCKBOX_IFRAME_ORIGIN: 'https://fields.example',
      LOCKBOX_FRAME_ANCESTORS: 'https://app.example',
      LOCKBOX_TRUST_PROXY: '10.42.0.0/16',
      LOCKBOX_KMS: 'transit',
      LOCKBOX_TRANSIT_ADDR: 'https://transit.example:8200',
      LOCKBOX_TRANSIT_TOKEN: 'real-transit-token',
    };
    await import('./index.js');
    await vi.waitFor(() => expect(started.listen).toHaveBeenCalledTimes(1));
    expect(started.migrate).toHaveBeenCalledBefore(started.listen);
    expect(started.warn.mock.calls).toEqual([
      [
        'LOCKBOX_TRANSIT_AUTH=token uses a long-lived Vault token; ' +
          'prefer LOCKBOX_TRANSIT_AUTH=kubernetes',
      ],
    ]);
  });
});
