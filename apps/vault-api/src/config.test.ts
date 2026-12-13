import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';
import { TransitKms } from './crypto/transit-kms.js';

const devKms = { LOCKBOX_KMS_SECRET: 'test-secret' };

const prodBase = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgres://u:p@db:5432/lockbox?sslmode=verify-full',
  REDIS_URL: 'rediss://:p@cache:6379',
  LOCKBOX_SESSION_SECRET: 'a-sufficiently-random-session-secret',
  LOCKBOX_VAULT_PROVIDER: 'provider-backed',
  LOCKBOX_VAULT_URL: 'https://vault.example',
  LOCKBOX_VAULT_TOKEN: 'real-token',
  LOCKBOX_IFRAME_ORIGIN: 'https://fields.example',
  LOCKBOX_FRAME_ANCESTORS: 'https://app.example',
  LOCKBOX_TRUST_PROXY: '10.42.0.0/16',
} as const;

const persistentDev = {
  NODE_ENV: 'development',
  DATABASE_URL: 'postgres://u:p@db:5432/lockbox',
  LOCKBOX_SESSION_SECRET: 's'.repeat(32),
  LOCKBOX_KMS_SECRET: 'k'.repeat(32),
} as const;

describe('loadConfig', () => {
  it('accepts a valid test config', () => {
    expect(() => loadConfig({ NODE_ENV: 'test', ...devKms })).not.toThrow();
  });

  it('accepts a valid production config', () => {
    expect(() => loadConfig({ ...prodBase })).not.toThrow();
  });

  it('requires datastores and TLS Redis in production', () => {
    expect(() => loadConfig({ ...prodBase, DATABASE_URL: undefined })).toThrow(/DATABASE_URL/);
    expect(() => loadConfig({ ...prodBase, REDIS_URL: 'redis://cache:6379' })).toThrow(/TLS/);
  });

  it('rejects non-https / localhost origins in production', () => {
    expect(() =>
      loadConfig({ ...prodBase, LOCKBOX_IFRAME_ORIGIN: 'http://localhost:5173' }),
    ).toThrow(/origin/);
  });

  it('refuses the local KMS and seed keys in production', () => {
    expect(() =>
      loadConfig({ ...prodBase, LOCKBOX_VAULT_PROVIDER: 'envelope', LOCKBOX_KMS: 'local' }),
    ).toThrow(/LOCKBOX_KMS/);
    expect(() =>
      loadConfig({ ...prodBase, LOCKBOX_SEED_TENANT_ID: '00000000-0000-4000-8000-000000000000' }),
    ).toThrow(/SEED/);
  });

  it('refuses known dev-secret placeholders outside development', () => {
    expect(() => loadConfig({ NODE_ENV: 'test', LOCKBOX_SESSION_SECRET: 'change-me' })).toThrow(
      /placeholder/,
    );
  });

  it('caps the CVV window at the hard maximum', () => {
    expect(() =>
      loadConfig({ NODE_ENV: 'test', ...devKms, LOCKBOX_CVV_TTL_MINUTES: '120' }),
    ).toThrow();
  });

  it('requires explicit key material when persisting with the local KMS in dev', () => {
    expect(() =>
      loadConfig({ NODE_ENV: 'development', DATABASE_URL: 'postgres://u:p@db:5432/lockbox' }),
    ).toThrow(/LOCKBOX_KMS_SECRET|LOCKBOX_SESSION_SECRET/);
  });

  it('rejects a session secret shorter than 32 chars when persisting', () => {
    expect(() =>
      loadConfig({
        NODE_ENV: 'development',
        DATABASE_URL: 'postgres://u:p@db:5432/lockbox',
        LOCKBOX_KMS_SECRET: 'k'.repeat(32),
        LOCKBOX_SESSION_SECRET: 'too-short',
      }),
    ).toThrow(/at least 32/);
  });

  it('rejects a non-https CORS origin in production', () => {
    expect(() => loadConfig({ ...prodBase, LOCKBOX_CORS_ORIGINS: 'http://evil.example' })).toThrow(
      /origin/,
    );
  });

  it('requires NODE_ENV to be set explicitly', () => {
    expect(() => loadConfig({ ...devKms })).toThrow(/NODE_ENV/);
  });

  it('refuses the local KMS with a database unless explicitly allowed for development', () => {
    expect(() => loadConfig({ ...persistentDev })).toThrow(/LOCKBOX_ALLOW_LOCAL_KMS/);
    expect(() => loadConfig({ ...persistentDev, LOCKBOX_ALLOW_LOCAL_KMS: 'true' })).not.toThrow();
  });

  it('refuses the local KMS override in production', () => {
    expect(() => loadConfig({ ...prodBase, LOCKBOX_ALLOW_LOCAL_KMS: 'true' })).toThrow(
      /LOCKBOX_ALLOW_LOCAL_KMS/,
    );
  });

  it('requires the previous key id and secret together', () => {
    const base = { NODE_ENV: 'test', ...devKms };
    expect(() => loadConfig({ ...base, LOCKBOX_KMS_PREVIOUS_KEY_ID: 'old' })).toThrow(
      /LOCKBOX_KMS_PREVIOUS_SECRET/,
    );
    expect(() => loadConfig({ ...base, LOCKBOX_KMS_PREVIOUS_SECRET: 'old-secret' })).toThrow(
      /LOCKBOX_KMS_PREVIOUS_KEY_ID/,
    );
  });

  it('refuses a previous key that shares its id with the current local key', () => {
    expect(() =>
      loadConfig({
        NODE_ENV: 'test',
        ...devKms,
        LOCKBOX_KMS_KEY_ID: 'same',
        LOCKBOX_KMS_PREVIOUS_KEY_ID: 'same',
        LOCKBOX_KMS_PREVIOUS_SECRET: 'old-secret',
      }),
    ).toThrow(/LOCKBOX_KMS_PREVIOUS_KEY_ID/);
  });

  it('refuses a previous key that shares its id with the current transit key', () => {
    const transit = {
      NODE_ENV: 'test',
      LOCKBOX_KMS: 'transit',
      LOCKBOX_TRANSIT_ADDR: 'https://transit.example',
      LOCKBOX_TRANSIT_TOKEN: 'real-transit-token',
      LOCKBOX_KMS_PREVIOUS_SECRET: 'old-secret',
    };
    expect(() =>
      loadConfig({ ...transit, LOCKBOX_KMS_PREVIOUS_KEY_ID: 'transit:lockbox' }),
    ).toThrow('LOCKBOX_KMS_PREVIOUS_KEY_ID must differ from the current key id "transit:lockbox"');
    const current = new TransitKms({
      addr: 'https://transit.example',
      keyName: 'cards',
      auth: { kind: 'token', token: 't' },
    });
    expect(() =>
      loadConfig({
        ...transit,
        LOCKBOX_TRANSIT_KEY_NAME: 'cards',
        LOCKBOX_KMS_PREVIOUS_KEY_ID: current.keyId,
      }),
    ).toThrow(`must differ from the current key id "${current.keyId}"`);
  });

  it('compares a previous key id with the key in use, not with one that is not', () => {
    const previous = { LOCKBOX_KMS_PREVIOUS_SECRET: 'old-secret' };
    expect(() =>
      loadConfig({
        NODE_ENV: 'test',
        ...devKms,
        ...previous,
        LOCKBOX_KMS_PREVIOUS_KEY_ID: 'transit:lockbox',
      }),
    ).not.toThrow();
    expect(() =>
      loadConfig({
        NODE_ENV: 'test',
        LOCKBOX_KMS: 'transit',
        LOCKBOX_TRANSIT_TOKEN: 'real-transit-token',
        LOCKBOX_KMS_KEY_ID: 'same',
        ...previous,
        LOCKBOX_KMS_PREVIOUS_KEY_ID: 'same',
      }),
    ).not.toThrow();
  });

  it('refuses previous-key settings that the vault provider would ignore', () => {
    const message =
      'LOCKBOX_KMS_PREVIOUS_KEY_ID and LOCKBOX_KMS_PREVIOUS_SECRET need ' +
      'LOCKBOX_VAULT_PROVIDER=envelope';
    const previous = {
      LOCKBOX_KMS_PREVIOUS_KEY_ID: 'old',
      LOCKBOX_KMS_PREVIOUS_SECRET: 'old-secret',
    };
    expect(() => loadConfig({ ...prodBase, ...previous })).toThrow(message);
    expect(() =>
      loadConfig({ NODE_ENV: 'test', LOCKBOX_VAULT_PROVIDER: 'provider-backed', ...previous }),
    ).toThrow(message);
    for (const name of Object.keys(previous)) {
      expect(() => loadConfig({ ...prodBase, [name]: 'old-value' })).toThrow(
        `Invalid configuration: ${message}`,
      );
    }
  });

  it('accepts a previous local key beside transit in production', () => {
    expect(() =>
      loadConfig({
        ...prodBase,
        LOCKBOX_VAULT_PROVIDER: 'envelope',
        LOCKBOX_KMS: 'transit',
        LOCKBOX_TRANSIT_ADDR: 'https://transit.example',
        LOCKBOX_TRANSIT_TOKEN: 'real-transit-token',
        LOCKBOX_KMS_PREVIOUS_KEY_ID: 'local-dev',
        LOCKBOX_KMS_PREVIOUS_SECRET: 'the-secret-that-wrapped-existing-cards',
      }),
    ).not.toThrow();
  });

  it('requires an explicit trusted proxy list in production', () => {
    for (const value of [undefined, 'true', '2', '0.0.0.0/0']) {
      expect(() => loadConfig({ ...prodBase, LOCKBOX_TRUST_PROXY: value })).toThrow(
        /LOCKBOX_TRUST_PROXY/,
      );
    }
  });
});
