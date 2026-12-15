import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

describe('retention and limit settings', () => {
  it('defaults to bounded reveal, retention and card limits', () => {
    expect(loadConfig({ NODE_ENV: 'test' })).toMatchObject({
      LOCKBOX_REVEAL_DAILY_CAP: 1000,
      LOCKBOX_RETENTION_DAYS: 90,
      LOCKBOX_AUDIT_RETENTION_DAYS: 400,
      LOCKBOX_TENANT_TOKENIZATION_ATTEMPTS_PER_MINUTE: 100,
      LOCKBOX_MAX_CARDS_PER_USER: 20,
      LOCKBOX_MAX_CARDS_PER_TENANT: 10_000,
      LOCKBOX_MAX_CARD_ROWS_PER_USER: 200,
      LOCKBOX_MAX_CARD_ROWS_PER_TENANT: 20_000,
    });
  });

  it('allows larger active card limits without requiring new row settings', () => {
    const config = loadConfig({
      NODE_ENV: 'test',
      LOCKBOX_MAX_CARDS_PER_USER: '300',
      LOCKBOX_MAX_CARDS_PER_TENANT: '25000',
    });
    expect(config.LOCKBOX_MAX_CARD_ROWS_PER_USER).toBeGreaterThanOrEqual(300);
    expect(config.LOCKBOX_MAX_CARD_ROWS_PER_TENANT).toBeGreaterThanOrEqual(25000);
  });

  it.each(['USER', 'TENANT'])(
    'rejects an explicit row limit below the active limit per %s',
    (scope) => {
      const active = `LOCKBOX_MAX_CARDS_PER_${scope}`;
      const rows = `LOCKBOX_MAX_CARD_ROWS_PER_${scope}`;
      expect(() => loadConfig({ NODE_ENV: 'test', [active]: '300', [rows]: '200' })).toThrow(rows);
    },
  );

  it('reads each setting as a whole number, down to its lower bound', () => {
    const config = loadConfig({
      NODE_ENV: 'test',
      LOCKBOX_REVEAL_DAILY_CAP: '1',
      LOCKBOX_RETENTION_DAYS: '1',
      LOCKBOX_AUDIT_RETENTION_DAYS: '365',
      LOCKBOX_TENANT_TOKENIZATION_ATTEMPTS_PER_MINUTE: '1',
      LOCKBOX_MAX_CARDS_PER_USER: '1',
      LOCKBOX_MAX_CARDS_PER_TENANT: '1',
      LOCKBOX_MAX_CARD_ROWS_PER_USER: '1',
      LOCKBOX_MAX_CARD_ROWS_PER_TENANT: '1',
    });
    expect(config).toMatchObject({
      LOCKBOX_REVEAL_DAILY_CAP: 1,
      LOCKBOX_RETENTION_DAYS: 1,
      LOCKBOX_AUDIT_RETENTION_DAYS: 365,
      LOCKBOX_TENANT_TOKENIZATION_ATTEMPTS_PER_MINUTE: 1,
      LOCKBOX_MAX_CARDS_PER_USER: 1,
      LOCKBOX_MAX_CARDS_PER_TENANT: 1,
      LOCKBOX_MAX_CARD_ROWS_PER_USER: 1,
      LOCKBOX_MAX_CARD_ROWS_PER_TENANT: 1,
    });
  });

  it.each([
    ['LOCKBOX_REVEAL_DAILY_CAP', '0'],
    ['LOCKBOX_REVEAL_DAILY_CAP', '2.5'],
    ['LOCKBOX_REVEAL_DAILY_CAP', 'many'],
    ['LOCKBOX_RETENTION_DAYS', '0'],
    ['LOCKBOX_RETENTION_DAYS', '-1'],
    ['LOCKBOX_AUDIT_RETENTION_DAYS', '364'],
    ['LOCKBOX_AUDIT_RETENTION_DAYS', '400.5'],
    ['LOCKBOX_TENANT_TOKENIZATION_ATTEMPTS_PER_MINUTE', '0'],
    ['LOCKBOX_TENANT_TOKENIZATION_ATTEMPTS_PER_MINUTE', '1.5'],
    ['LOCKBOX_MAX_CARDS_PER_USER', '0'],
    ['LOCKBOX_MAX_CARDS_PER_TENANT', '0'],
    ['LOCKBOX_MAX_CARD_ROWS_PER_USER', '1.5'],
    ['LOCKBOX_MAX_CARD_ROWS_PER_TENANT', '1.5'],
  ])('rejects %s=%s', (name, value) => {
    expect(() => loadConfig({ NODE_ENV: 'test', [name]: value })).toThrow(name);
  });
});

const PROD = {
  NODE_ENV: 'production',
  DATABASE_URL:
    'postgres://lockbox:not-a-real-password@db.internal.example:5432/lockbox?sslmode=verify-full',
  REDIS_URL: 'rediss://:not-a-real-password@cache.internal.example:6379',
  LOCKBOX_SESSION_SECRET: 'a-sufficiently-random-session-secret',
  LOCKBOX_VAULT_PROVIDER: 'provider-backed',
  LOCKBOX_VAULT_URL: 'https://vault.example',
  LOCKBOX_VAULT_TOKEN: 'real-token',
  LOCKBOX_IFRAME_ORIGIN: 'https://fields.example',
  LOCKBOX_FRAME_ANCESTORS: 'https://app.example',
  LOCKBOX_TRUST_PROXY: '10.42.0.0/16',
} as const;

const DB = 'postgres://lockbox:not-a-real-password@db.internal.example:5432/lockbox';

function problemOf(env: NodeJS.ProcessEnv): string {
  try {
    loadConfig(env);
    return 'no problem';
  } catch (err) {
    return err instanceof Error ? err.message : 'not an error';
  }
}

describe('production datastore addresses', () => {
  const SSLMODE = 'Invalid configuration: DATABASE_URL must set sslmode=verify-full in production';
  const PASSWORD = 'Invalid configuration: REDIS_URL must include a password in production';

  it.each([
    ['has no sslmode', DB],
    ['only requires TLS', `${DB}?sslmode=require`],
    ['checks the authority and not the host name', `${DB}?sslmode=verify-ca`],
    ['switches TLS off', `${DB}?sslmode=disable`],
    ['spells the mode in another case', `${DB}?sslmode=VERIFY-FULL`],
    ['sets a second, weaker sslmode', `${DB}?sslmode=verify-full&sslmode=require`],
    ['names the mode outside the query', `${DB.replace('/lockbox', '/sslmode=verify-full')}`],
    ['names the mode in another parameter', `${DB}?application_name=sslmode=verify-full`],
    ['cannot be read as a URL', 'db.internal.example:5432/lockbox sslmode=verify-full'],
    ['is not a URL at all', 'postgres://lockbox:not-a-real-password@:5432:x/?sslmode=verify-full'],
  ])('refuses a database address that %s', (_what, DATABASE_URL) => {
    expect(problemOf(PROD)).toBe('no problem');
    // The whole message: nothing of the address is in it.
    expect(problemOf({ ...PROD, DATABASE_URL })).toBe(SSLMODE);
  });

  it('accepts sslmode=verify-full beside other parameters', () => {
    const DATABASE_URL = `${DB}?application_name=lockbox&sslmode=verify-full&connect_timeout=5`;
    expect(problemOf({ ...PROD, DATABASE_URL: DB })).toBe(SSLMODE);
    expect(problemOf({ ...PROD, DATABASE_URL })).toBe('no problem');
  });

  it.each([
    ['has no credentials', 'rediss://cache.internal.example:6379'],
    ['has a user name and no password', 'rediss://lockbox@cache.internal.example:6379'],
    ['has an empty password', 'rediss://lockbox:@cache.internal.example:6379'],
    ['cannot be read as a URL', 'rediss://:not-a-real-password@:6379:x'],
  ])('refuses a Redis address that %s', (_what, REDIS_URL) => {
    expect(problemOf(PROD)).toBe('no problem');
    expect(problemOf({ ...PROD, REDIS_URL })).toBe(PASSWORD);
  });

  it('accepts a Redis password with or without a user name', () => {
    expect(problemOf({ ...PROD, REDIS_URL: 'rediss://cache.internal.example:6379' })).toBe(
      PASSWORD,
    );
    const withUser = 'rediss://lockbox:not-a-real-password@cache.internal.example:6379/0';
    expect(problemOf({ ...PROD, REDIS_URL: withUser })).toBe('no problem');
    expect(problemOf(PROD)).toBe('no problem');
  });

  it.each([
    ['switches TLS off with an empty tls parameter', `${PROD.REDIS_URL}?tls=`],
    ['sets a harmless-looking parameter', `${PROD.REDIS_URL}?family=6`],
    ['sets a parameter after a database number', `${PROD.REDIS_URL}/0?tls=`],
    ['ends with a question mark', `${PROD.REDIS_URL}?`],
  ])('refuses a Redis address that %s', (_what, REDIS_URL) => {
    expect(problemOf(PROD)).toBe('no problem');
    // The whole message: nothing of the address is in it.
    expect(problemOf({ ...PROD, REDIS_URL })).toBe(
      'Invalid configuration: REDIS_URL must not carry query parameters in production',
    );
  });

  it('accepts a Redis address with query parameters outside production', () => {
    for (const NODE_ENV of ['development', 'test']) {
      const config = loadConfig({ NODE_ENV, REDIS_URL: 'redis://localhost:6379?family=6' });
      expect(config.REDIS_URL).toBe('redis://localhost:6379?family=6');
    }
  });

  it('reports a Redis address without TLS and without a password as both', () => {
    expect(problemOf({ ...PROD, REDIS_URL: 'redis://cache.internal.example:6379' })).toBe(
      'Invalid configuration: REDIS_URL must use TLS (rediss://) in production; ' +
        'REDIS_URL must include a password in production',
    );
  });

  it('leaves the addresses of other environments alone', () => {
    const env = {
      NODE_ENV: 'development',
      DATABASE_URL: DB,
      REDIS_URL: 'redis://localhost:6379',
      LOCKBOX_SESSION_SECRET: 's'.repeat(32),
      LOCKBOX_KMS_SECRET: 'k'.repeat(32),
      LOCKBOX_ALLOW_LOCAL_KMS: 'true',
    };
    expect(problemOf(env)).toBe('no problem');
    expect(problemOf({ ...env, NODE_ENV: 'production' })).toContain(
      'DATABASE_URL must set sslmode=verify-full in production',
    );
  });
});

describe('production certificate checks', () => {
  it('refuses to start with the certificate checks of Node switched off', () => {
    expect(problemOf(PROD)).toBe('no problem');
    expect(problemOf({ ...PROD, NODE_TLS_REJECT_UNAUTHORIZED: '0' })).toBe(
      'Invalid configuration: NODE_TLS_REJECT_UNAUTHORIZED=0 must not be set in production',
    );
  });

  it.each(['1', '', '00', 'false'])(
    'accepts NODE_TLS_REJECT_UNAUTHORIZED=%s, which leaves the checks on',
    (value) => {
      expect(problemOf({ ...PROD, NODE_TLS_REJECT_UNAUTHORIZED: value })).toBe('no problem');
    },
  );

  it('leaves other environments alone', () => {
    const off = { NODE_TLS_REJECT_UNAUTHORIZED: '0' };
    expect(problemOf({ NODE_ENV: 'development', ...off })).toBe('no problem');
    expect(problemOf({ NODE_ENV: 'test', ...off })).toBe('no problem');
  });
});
