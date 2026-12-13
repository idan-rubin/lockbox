import { describe, expect, it } from 'vitest';
import { LocalKms } from './kms.js';

const IV_LEN = 12;
const TAG_LEN = 16;

const kms = new LocalKms('test', 'test-secret');

// unwrap throws before it returns a promise; awaited like this it rejects, as it does in the vault.
const unwrap = async (wrapped: Buffer): Promise<Buffer> => kms.unwrap(wrapped);

describe('LocalKms', () => {
  it('unwraps what it wrapped', async () => {
    const dek = Buffer.alloc(32, 7);
    const wrapped = await kms.wrap(dek);
    expect(wrapped.length).toBe(IV_LEN + TAG_LEN + dek.length);
    expect((await unwrap(wrapped)).equals(dek)).toBe(true);
  });

  it('rejects a wrapped key whose tag is not 16 bytes', async () => {
    const wrapped = await kms.wrap(Buffer.alloc(0));
    await expect(unwrap(wrapped.subarray(0, IV_LEN + 4))).rejects.toThrow(
      /unexpected nonce or tag length/,
    );
  });

  it('rejects a wrapped key whose nonce is not 12 bytes', async () => {
    const wrapped = await kms.wrap(Buffer.alloc(0));
    await expect(unwrap(wrapped.subarray(0, 8))).rejects.toThrow(/unexpected nonce or tag length/);
  });
});
