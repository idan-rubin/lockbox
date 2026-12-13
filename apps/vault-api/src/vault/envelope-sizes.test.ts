import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { type Kms, LocalKms } from '../crypto/kms.js';
import { EnvelopeVaultProvider } from './envelope.js';

const pan = {
  tenantId: 't',
  classification: 'pan',
  value: '4242424242424242',
  aad: 't:c:pan',
} as const;

type Field = 'i' | 't';

function resized(vaultRef: string, field: Field, bytes: number): string {
  const record = JSON.parse(Buffer.from(vaultRef, 'base64url').toString('utf8')) as Record<
    Field,
    string
  >;
  record[field] = randomBytes(bytes).toString('base64');
  return Buffer.from(JSON.stringify(record), 'utf8').toString('base64url');
}

function counting(kms: Kms) {
  const calls = { wrap: 0, unwrap: 0 };
  const counted: Kms = {
    keyId: kms.keyId,
    wrap: (plaintext) => {
      calls.wrap += 1;
      return kms.wrap(plaintext);
    },
    unwrap: (wrapped) => {
      calls.unwrap += 1;
      return kms.unwrap(wrapped);
    },
  };
  return { kms: counted, calls };
}

describe('EnvelopeVaultProvider with a record of another nonce or tag size', () => {
  const previousKms = new LocalKms('old', 'old-secret');
  const before = new EnvelopeVaultProvider(previousKms);

  /** A vault that holds the key of a stored record as its previous key, and counts its calls. */
  async function vaultAndRecord() {
    const { vaultRef } = await before.store(pan);
    const current = counting(new LocalKms('new', 'new-secret'));
    const previous = counting(previousKms);
    const vault = new EnvelopeVaultProvider(current.kms, [previous.kms]);
    const calls = () => ({ current: current.calls, previous: previous.calls });
    return { vault, vaultRef, calls };
  }

  const operations: [
    string,
    (vault: EnvelopeVaultProvider, vaultRef: string) => Promise<unknown>,
  ][] = [
    ['reveal', (vault, vaultRef) => vault.reveal({ tenantId: 't', vaultRef, aad: pan.aad })],
    ['verify', (vault, vaultRef) => vault.verify({ tenantId: 't', vaultRef, aad: pan.aad })],
    ['rewrap', (vault, vaultRef) => vault.rewrap(vaultRef)],
  ];

  const otherSizes = [
    ['a tag of 4 bytes', 't', 4],
    ['a tag of 17 bytes', 't', 17],
    ['no tag', 't', 0],
    ['a nonce of 16 bytes', 'i', 16],
    ['a nonce of 11 bytes', 'i', 11],
  ] as const;

  describe.each(operations)('%s', (_name, operation) => {
    it.each(otherSizes)(
      'rejects a record with %s and does not unwrap its data key',
      async (_what, field, bytes) => {
        const { vault, vaultRef, calls } = await vaultAndRecord();
        await expect(operation(vault, resized(vaultRef, field, bytes))).rejects.toThrow(
          'Vault bundle has an unexpected nonce or tag length',
        );
        expect(calls()).toEqual({
          current: { wrap: 0, unwrap: 0 },
          previous: { wrap: 0, unwrap: 0 },
        });
      },
    );

    it('unwraps the data key of a record with a nonce of 12 and a tag of 16 bytes', async () => {
      const { vault, vaultRef, calls } = await vaultAndRecord();
      await operation(vault, resized(vaultRef, 'i', 12)).catch(() => undefined);
      expect(calls().previous).toEqual({ wrap: 0, unwrap: 1 });
    });
  });

  // The sizes of a record say nothing about the key that wrapped its data key.
  describe('verifyDataKey', () => {
    it.each(otherSizes)('unwraps the data key of a record with %s', async (_what, field, bytes) => {
      const { vault, vaultRef, calls } = await vaultAndRecord();
      await expect(vault.verifyDataKey(resized(vaultRef, field, bytes))).resolves.toBeUndefined();
      expect(calls()).toEqual({
        current: { wrap: 0, unwrap: 0 },
        previous: { wrap: 0, unwrap: 1 },
      });
    });
  });
});
