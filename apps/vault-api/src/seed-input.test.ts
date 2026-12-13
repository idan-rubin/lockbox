import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { parseSeed, readSeedSource } from './seed-input.js';

const SECRET_KEY = 'sk_live_fixture-9f3c1a7e-5b2d4086-9f3c';
const PUBLIC_KEY = 'pk_live_1b2c3d4e5f60718293a4b5c6d7e8f901';
const TENANT_1 = '11111111-1111-4111-8111-111111111111';
const TENANT_2 = '22222222-2222-4222-8222-222222222222';
const tenant = { tenantId: TENANT_1, publicKey: PUBLIC_KEY, secretKey: SECRET_KEY };

function seedError(raw: string): Error {
  try {
    parseSeed(raw);
  } catch (err) {
    if (err instanceof Error) return err;
  }
  throw new Error('parseSeed accepted the seed');
}

describe('readSeedSource', () => {
  it('reads the seed from standard input when LOCKBOX_SEED is not set', async () => {
    const stdin = Readable.from(['[{"tenantId":', '"t"}]']);
    expect(await readSeedSource({}, stdin)).toBe('[{"tenantId":"t"}]');
  });

  it('prefers LOCKBOX_SEED when it is set', async () => {
    const stdin = Readable.from(['ignored']);
    expect(await readSeedSource({ LOCKBOX_SEED: '[]' }, stdin)).toBe('[]');
  });
});

describe('parseSeed', () => {
  it('returns the tenants of a valid seed', () => {
    const live = { ...tenant, mode: 'live' };
    const other = {
      tenantId: TENANT_2,
      publicKey: 'pk_test_2a3b4c5d6e7f8091a2b3c4d5e6f70812',
      secretKey: 'sk_test_fixture-2a3b4c5d-6e7f8091-a2b3',
    };
    expect(parseSeed(JSON.stringify([live, other]))).toEqual([live, other]);
  });

  it('requires a UUID as tenantId and names only the entry and the field', () => {
    const notUuids = [
      'tenant-1',
      '',
      '11111111-1111-4111-8111-11111111111',
      '11111111-1111-4111-8111-1111111111111',
      '11111111111141118111111111111111',
      '{11111111-1111-4111-8111-111111111111}',
      ' 11111111-1111-4111-8111-111111111111',
      'g1111111-1111-4111-8111-111111111111',
      42,
      null,
    ];
    for (const tenantId of notUuids) {
      const { message } = seedError(JSON.stringify([tenant, { ...tenant, tenantId }]));
      expect({ tenantId, message }).toEqual({
        tenantId,
        message: 'Invalid seed: entry 1 tenantId must be a UUID',
      });
    }
    const { publicKey, secretKey } = tenant;
    expect(seedError(JSON.stringify([{ publicKey, secretKey }])).message).toBe(
      'Invalid seed: entry 0 tenantId must be a UUID',
    );
  });

  it('takes every UUID the database stores, whatever its version', () => {
    for (const tenantId of [
      '00000000-0000-0000-0000-000000000001',
      'ffffffff-ffff-ffff-ffff-ffffffffffff',
      '0190a5c4-3b1e-7c5d-9e2f-1a2b3c4d5e6f',
    ]) {
      expect(parseSeed(JSON.stringify([{ ...tenant, tenantId }]))).toEqual([
        { ...tenant, tenantId },
      ]);
    }
  });

  it('requires 32 characters of a public and of a secret key', () => {
    const short = 'k'.repeat(31);
    const enough = 'k'.repeat(32);
    expect(
      parseSeed(JSON.stringify([{ ...tenant, publicKey: enough, secretKey: enough }])),
    ).toEqual([{ ...tenant, publicKey: enough, secretKey: enough }]);

    expect(seedError(JSON.stringify([{ ...tenant, publicKey: short }])).message).toBe(
      'Invalid seed: entry 0 publicKey must be a string of at least 32 characters',
    );
    const { message } = seedError(JSON.stringify([tenant, { ...tenant, secretKey: short }]));
    expect(message).toBe(
      'Invalid seed: entry 1 secretKey must be a string of at least 32 characters',
    );
    expect(message).not.toContain(short);
  });

  it('reports malformed JSON without quoting any of it', () => {
    // A JSON parser quotes the text around the error, here the secret key that lost its quotes.
    const unquoted = `[{"tenantId":"${TENANT_1}","publicKey":"${PUBLIC_KEY}","secretKey":${SECRET_KEY}}]`;
    for (const raw of [unquoted, SECRET_KEY, `[${JSON.stringify(tenant)}`]) {
      const error = seedError(raw);
      expect(error.message).toBe('The seed is not valid JSON');
      expect(error.stack).not.toContain('sk_live');
      expect(error.cause).toBeUndefined();
    }
  });

  it('names the entry and the field of a bad entry, never a value', () => {
    const raw = JSON.stringify([
      tenant,
      { tenantId: TENANT_2, publicKey: SECRET_KEY, secretKey: '' },
      { tenantId: TENANT_2, publicKey: PUBLIC_KEY, secretKey: SECRET_KEY, mode: 7 },
      { tenantId: 'not-a-uuid', secretKey: { nested: SECRET_KEY } },
    ]);
    const { message } = seedError(raw);
    expect(message).toBe(
      'Invalid seed: entry 1 secretKey must be a string of at least 32 characters; ' +
        'entry 2 mode must be a string; ' +
        'entry 3 tenantId must be a UUID; ' +
        'entry 3 publicKey must be a string of at least 32 characters; ' +
        'entry 3 secretKey must be a string of at least 32 characters',
    );
    for (const value of [SECRET_KEY, 'not-a-uuid', '2222', 'pk_live_', 'nested']) {
      expect(message).not.toContain(value);
    }
  });

  it('rejects an entry that is not an object', () => {
    const { message } = seedError(JSON.stringify([tenant, SECRET_KEY, null]));
    expect(message).toBe('Invalid seed: entry 1 must be an object; entry 2 must be an object');
  });

  it('rejects a seed that is not a non-empty array', () => {
    const expected =
      'Invalid seed: expected a non-empty JSON array of {tenantId,publicKey,secretKey,mode?}';
    for (const seed of [tenant, [], SECRET_KEY, 42, null]) {
      expect(seedError(JSON.stringify(seed)).message).toBe(expected);
    }
  });

  it('ignores fields it does not know', () => {
    const raw = JSON.stringify([{ ...tenant, note: 'first tenant' }]);
    expect(parseSeed(raw)).toEqual([tenant]);
  });
});
