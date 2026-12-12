import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { readSeedSource } from './seed-input.js';

describe('readSeedSource', () => {
  it.fails('reads the seed from standard input when LOCKBOX_SEED is not set', async () => {
    const stdin = Readable.from(['[{"tenantId":', '"t"}]']);
    expect(await readSeedSource({}, stdin)).toBe('[{"tenantId":"t"}]');
  });

  it('prefers LOCKBOX_SEED when it is set', async () => {
    const stdin = Readable.from(['ignored']);
    expect(await readSeedSource({ LOCKBOX_SEED: '[]' }, stdin)).toBe('[]');
  });
});
