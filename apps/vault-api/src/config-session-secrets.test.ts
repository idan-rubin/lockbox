import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

const CURRENT = 'a-sufficiently-random-session-secret';
const PREVIOUS = 'the-session-secret-before-a-rotation';

const prodBase = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgres://u:p@db:5432/lockbox?sslmode=verify-full',
  REDIS_URL: 'rediss://:p@cache:6379',
  LOCKBOX_SESSION_SECRET: CURRENT,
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
  LOCKBOX_SESSION_SECRET: CURRENT,
  LOCKBOX_KMS_SECRET: 'k'.repeat(32),
  LOCKBOX_ALLOW_LOCAL_KMS: 'true',
} as const;

const inMemory = { NODE_ENV: 'test', LOCKBOX_KMS_SECRET: 'test-secret' } as const;

function problem(env: NodeJS.ProcessEnv): string {
  try {
    loadConfig(env);
  } catch (err) {
    if (err instanceof Error) return err.message;
  }
  return 'accepted';
}

describe('loadConfig: the previous session secret', () => {
  it('reads the previous session secret beside the current one', () => {
    for (const base of [prodBase, persistentDev, inMemory]) {
      const config = loadConfig({ ...base, LOCKBOX_SESSION_PREVIOUS_SECRET: PREVIOUS });
      expect(config.LOCKBOX_SESSION_PREVIOUS_SECRET).toBe(PREVIOUS);
    }
    expect(loadConfig({ ...prodBase }).LOCKBOX_SESSION_PREVIOUS_SECRET).toBeUndefined();
  });

  it('holds it to the minimum length where the current one is held to it', () => {
    const short = 'p'.repeat(31);
    const expected =
      'Invalid configuration: LOCKBOX_SESSION_PREVIOUS_SECRET must be at least 32 characters';
    for (const base of [prodBase, persistentDev]) {
      expect(problem({ ...base, LOCKBOX_SESSION_PREVIOUS_SECRET: short })).toBe(expected);
      expect(problem({ ...base, LOCKBOX_SESSION_PREVIOUS_SECRET: 'p'.repeat(32) })).toBe(
        'accepted',
      );
    }
    // Without a database the current secret may be short as well.
    expect(problem({ ...inMemory, LOCKBOX_SESSION_PREVIOUS_SECRET: short })).toBe('accepted');
  });

  it('refuses a known development value outside development', () => {
    const placeholder = 'dev-session-secret-change-me-please';
    const expected =
      'Invalid configuration: LOCKBOX_SESSION_PREVIOUS_SECRET is a known dev placeholder; ' +
      'set a real secret';
    expect(problem({ ...prodBase, LOCKBOX_SESSION_PREVIOUS_SECRET: placeholder })).toBe(expected);
    expect(problem({ ...inMemory, LOCKBOX_SESSION_PREVIOUS_SECRET: placeholder })).toBe(expected);
    expect(problem({ ...persistentDev, LOCKBOX_SESSION_PREVIOUS_SECRET: placeholder })).toBe(
      'accepted',
    );
  });

  it('refuses a previous session secret that is the current one, without quoting it', () => {
    const expected =
      'Invalid configuration: LOCKBOX_SESSION_PREVIOUS_SECRET must differ from ' +
      'LOCKBOX_SESSION_SECRET';
    for (const base of [prodBase, persistentDev]) {
      const message = problem({ ...base, LOCKBOX_SESSION_PREVIOUS_SECRET: CURRENT });
      expect(message).toBe(expected);
      expect(message).not.toContain(CURRENT);
    }
    const same = { LOCKBOX_SESSION_SECRET: 'short', LOCKBOX_SESSION_PREVIOUS_SECRET: 'short' };
    expect(problem({ ...inMemory, ...same })).toBe(expected);
  });
});
