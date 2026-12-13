import { afterEach, describe, expect, it } from 'vitest';
import { RUNNING, changedNothing, cleanup, liveVault, sandbox } from './deploy-sandbox.js';

// The addresses and origins scripts/deploy.sh takes, checked before it changes anything: a
// value the vault would refuse to start with stops the deploy. Runs against the stand-ins of
// deploy-sandbox.ts.

afterEach(cleanup);

const DATABASE = 'postgresql://vault:pw@db.example.test:5432/lockbox';
const VERIFIED = `${DATABASE}?sslmode=verify-full`;

describe('deploy.sh prod database address', { timeout: 120_000 }, () => {
  it('refuses an address that sets sslmode=verify-full twice', () => {
    const run = sandbox().deploy('prod', { DATABASE_URL: `${VERIFIED}&sslmode=verify-full` });

    expect(run.status).toBe(1);
    expect(run.output).toContain('DATABASE_URL must set sslmode=verify-full, and set sslmode once');
    expect(run.output).not.toContain('pw');
    expect(run.calls).toBe('');
  });

  it('refuses an address that names more than one host', () => {
    const box = sandbox();
    for (const url of [
      'postgresql://vault:pw@db1.example.test,db2.example.test:5432/lockbox?sslmode=verify-full',
      'postgresql://vault:pw@db1.example.test:5432,db2.example.test:5432/lockbox?sslmode=verify-full',
      'postgresql://vault:pw@/lockbox?host=db1.example.test,db2.example.test&sslmode=verify-full',
    ]) {
      const run = box.deploy('prod', { DATABASE_URL: url });
      expect({ url, status: run.status }).toEqual({ url, status: 1 });
      expect(run.output).toContain('DATABASE_URL must name one host');
      // The address holds the password, so no part of it is shown.
      expect(run.output).not.toContain('pw');
      expect(run.output).not.toContain('example.test');
      expect(run.calls).toBe('');
    }

    // A comma in the password is not a second host.
    const run = box.deploy('prod', {
      DATABASE_URL: 'postgresql://vault:p,w@db.example.test:5432/lockbox?sslmode=verify-full',
    });
    expect(run.status).toBe(0);
  });

  it('takes an address that differs only in sslmode as the same database', () => {
    for (const [held, given] of [
      [DATABASE, VERIFIED],
      [`${DATABASE}?sslmode=require`, VERIFIED],
      [
        `${DATABASE}?sslmode=require&application_name=vault`,
        `${DATABASE}?application_name=vault&sslmode=verify-full`,
      ],
      [
        `${DATABASE}?application_name=vault#primary`,
        `${DATABASE}?application_name=vault&sslmode=verify-full#primary`,
      ],
    ] as const) {
      const box = sandbox();
      // As a deploy before the rule on sslmode stored it.
      box.liveSecret({ ...liveVault(), DATABASE_URL: held });

      const run = box.deploy('prod', {
        ...RUNNING.transit,
        DATABASE_URL: given,
        STUB_DRAIN_GET_FAIL: '1',
      });

      expect({ held, status: run.status }).toEqual({ held, status: 0 });
      expect(box.secret()).toMatchObject({ DATABASE_URL: given });
      // The cards did not move, so the deploy has no reason to read them all again.
      expect(run.calls).not.toContain('verify-keys');
    }
  });

  it('takes any other difference in the address as a move', () => {
    for (const given of [
      'postgresql://vault:pw@db2.example.test:5432/lockbox?sslmode=verify-full',
      'postgresql://vault:pw@db.example.test:5433/lockbox?sslmode=verify-full',
      'postgresql://vault:pw@db.example.test:5432/cards?sslmode=verify-full',
      'postgresql://other:pw@db.example.test:5432/lockbox?sslmode=verify-full',
      `${VERIFIED}&options=-csearch_path%3Dother`,
      `${VERIFIED}#replica`,
    ]) {
      const box = sandbox();
      box.liveSecret(liveVault());

      const refused = box.deploy('prod', { ...RUNNING.transit, DATABASE_URL: given });
      expect({ given, status: refused.status }).toEqual({ given, status: 1 });
      expect(refused.output).toContain('then set LOCKBOX_DATABASE_MOVED=true');
      // The setting switches this check off, so it is not the advice for a change of sslmode.
      expect(refused.output).toContain('differs only in sslmode is the same database');
      expect(refused.output).not.toContain('pw');
      expect(changedNothing(refused.calls)).toBe(true);
      expect(box.secret()).toEqual(liveVault());

      const confirmed = box.deploy('prod', {
        ...RUNNING.transit,
        STUB_REPLICAS: '0',
        DATABASE_URL: given,
        LOCKBOX_DATABASE_MOVED: 'true',
      });
      expect({ given, status: confirmed.status }).toEqual({ given, status: 0 });
      expect(confirmed.calls).toContain('node dist/admin.js verify-keys');
    }
  });
});

describe('deploy.sh embedding origins', { timeout: 120_000 }, () => {
  const LIST = 'https://app.example.test,https://www.example.test';

  it('takes a list separated by commas only, as the vault and the card form read it', () => {
    for (const env of ['local', 'prod'] as const) {
      const box = sandbox();
      for (const value of [
        'https://app.example.test https://www.example.test',
        'https://app.example.test, https://www.example.test',
        'https://app.example.test\thttps://www.example.test',
        'https://app.example.test\nhttps://www.example.test',
        ' https://app.example.test',
        'https://app.example.test ',
      ]) {
        const run = box.deploy(env, { ALLOWED_ORIGINS: value });
        expect({ env, value, status: run.status }).toEqual({ env, value, status: 1 });
        expect(run.output).toContain('ALLOWED_ORIGINS must be a list separated by commas');
        expect(run.calls).toBe('');
      }

      const run = box.deploy(env, { ALLOWED_ORIGINS: LIST });
      expect(run.status).toBe(0);
      expect(box.secret()).toMatchObject({ LOCKBOX_FRAME_ANCESTORS: LIST });
      expect(run.calls).toContain(`--build-arg VITE_ALLOWED_ORIGINS=${LIST} `);
    }
  });

  it('takes only https origins that are not localhost for production', () => {
    const box = sandbox();
    for (const value of [
      'http://app.example.test',
      'app.example.test',
      'https://',
      `${LIST},http://other.example.test`,
      'https://localhost',
      'https://localhost:3000',
      'https://LOCALHOST:3000',
      'https://user@localhost',
      'https://127.0.0.1',
      'https://127.0.0.1:8443/',
      `${LIST},https://localhost:5173`,
    ]) {
      const run = box.deploy('prod', { ALLOWED_ORIGINS: value });
      expect({ value, status: run.status }).toEqual({ value, status: 1 });
      expect(run.output).toContain('ALLOWED_ORIGINS must list origins that start with https://');
      expect(run.calls).toBe('');
    }
    for (const value of [
      'https://app.example.test:8443',
      'https://localhost.example.test,https://127.0.0.10',
    ]) {
      const run = box.deploy('prod', { ALLOWED_ORIGINS: value });
      expect({ value, status: run.status }).toEqual({ value, status: 0 });
    }

    // The local vault takes the origins of a development machine.
    expect(sandbox().deploy('local', { ALLOWED_ORIGINS: 'http://localhost:3000' }).status).toBe(0);
  });
});

describe('deploy.sh prod transit and cache addresses', { timeout: 120_000 }, () => {
  it('refuses a transit address that is not https', () => {
    const box = sandbox();
    for (const address of [
      'http://transit.example.test:8200',
      'transit.example.test:8200',
      'HTTPS://transit.example.test:8200',
      ' https://transit.example.test:8200',
    ]) {
      const run = box.deploy('prod', { LOCKBOX_TRANSIT_ADDR: address });
      expect({ address, status: run.status }).toEqual({ address, status: 1 });
      expect(run.output).toContain('LOCKBOX_TRANSIT_ADDR must start with https://');
      expect(run.calls).toBe('');
    }
  });

  it('refuses a cache address that carries a query string', () => {
    const box = sandbox();
    for (const url of [
      'rediss://:pw@cache.example.test:6379?family=6',
      'rediss://vault:pw@cache.example.test:6379/0?tls=false',
    ]) {
      const run = box.deploy('prod', { REDIS_URL: url });
      expect({ url, status: run.status }).toEqual({ url, status: 1 });
      expect(run.output).toContain('REDIS_URL must not carry query parameters');
      expect(run.output).not.toContain('pw');
      expect(run.output).not.toContain('cache.example.test');
      expect(run.calls).toBe('');
    }

    // The local stack is not held to it.
    expect(
      sandbox().deploy('local', { REDIS_URL: 'redis://vault-redis:6379?family=6' }).status,
    ).toBe(0);
  });
});
