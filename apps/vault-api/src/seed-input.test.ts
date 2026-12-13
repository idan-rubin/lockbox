import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { parseSeed, readSeedSource } from './seed-input.js';

const SECRET_KEY = 'sk_live_9f3c1a7e5b2d4086';
const tenant = { tenantId: 'tenant-1', publicKey: 'pk_live_1', secretKey: SECRET_KEY };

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
    const other = { tenantId: 'tenant-2', publicKey: 'pk_test_2', secretKey: 'sk_test_2' };
    expect(parseSeed(JSON.stringify([live, other]))).toEqual([live, other]);
  });

  it('reports malformed JSON without quoting any of it', () => {
    // A JSON parser quotes the text around the error, here the secret key that lost its quotes.
    const unquoted = `[{"tenantId":"tenant-1","publicKey":"pk_live_1","secretKey":${SECRET_KEY}}]`;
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
      { tenantId: 'tenant-2', publicKey: SECRET_KEY, secretKey: '' },
      { tenantId: 'tenant-3', publicKey: 'pk_live_3', secretKey: SECRET_KEY, mode: 7 },
      { tenantId: 'tenant-4', secretKey: { nested: SECRET_KEY } },
    ]);
    const { message } = seedError(raw);
    expect(message).toBe(
      'Invalid seed: entry 1 secretKey must be a non-empty string; ' +
        'entry 2 mode must be a string; ' +
        'entry 3 publicKey must be a non-empty string; ' +
        'entry 3 secretKey must be a non-empty string',
    );
    for (const value of [SECRET_KEY, 'tenant-', 'pk_live_', 'nested']) {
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
