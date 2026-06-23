import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

const devKms = { LOCKBOX_KMS_SECRET: 'test-secret' };

const prodBase = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgres://u:p@db:5432/lockbox',
  REDIS_URL: 'rediss://cache:6379',
  LOCKBOX_SESSION_SECRET: 'a-sufficiently-random-session-secret',
  LOCKBOX_VAULT_PROVIDER: 'provider-backed',
  LOCKBOX_VAULT_URL: 'https://vault.example',
  LOCKBOX_VAULT_TOKEN: 'real-token',
  LOCKBOX_IFRAME_ORIGIN: 'https://fields.example',
  LOCKBOX_FRAME_ANCESTORS: 'https://app.example',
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
});
