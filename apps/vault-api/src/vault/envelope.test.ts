import { describe, expect, it } from 'vitest';
import { type Kms, LocalKms } from '../crypto/kms.js';
import { EnvelopeVaultProvider } from './envelope.js';

const vault = new EnvelopeVaultProvider(new LocalKms('test', 'test-secret'));

function tamper(vaultRef: string): string {
  const bundle = JSON.parse(Buffer.from(vaultRef, 'base64url').toString('utf8')) as { c: string };
  const ciphertext = Buffer.from(bundle.c, 'base64');
  ciphertext[0] = (ciphertext[0] ?? 0) ^ 0xff;
  bundle.c = ciphertext.toString('base64');
  return Buffer.from(JSON.stringify(bundle), 'utf8').toString('base64url');
}

describe('EnvelopeVaultProvider', () => {
  it('round-trips a secret and never exposes plaintext in the reference', async () => {
    const { vaultRef } = await vault.store({
      tenantId: 't',
      classification: 'pan',
      value: '4242424242424242',
      aad: 't:c:pan',
    });
    expect(vaultRef).not.toContain('4242');
    const { value } = await vault.reveal({ tenantId: 't', vaultRef, aad: 't:c:pan' });
    expect(value).toBe('4242424242424242');
  });

  it('fails to reveal when the AAD binding does not match', async () => {
    const { vaultRef } = await vault.store({
      tenantId: 't',
      classification: 'pan',
      value: 'secret',
      aad: 't:card-1:pan',
    });
    await expect(vault.reveal({ tenantId: 't', vaultRef, aad: 't:card-2:pan' })).rejects.toThrow();
  });

  it('fails to reveal tampered ciphertext', async () => {
    const { vaultRef } = await vault.store({
      tenantId: 't',
      classification: 'pan',
      value: 'secret',
      aad: 't:c:pan',
    });
    await expect(
      vault.reveal({ tenantId: 't', vaultRef: tamper(vaultRef), aad: 't:c:pan' }),
    ).rejects.toThrow();
  });

  it('requires AAD to store', async () => {
    await expect(
      vault.store({ tenantId: 't', classification: 'pan', value: 'secret' }),
    ).rejects.toThrow();
  });

  it('rejects a DEK of the wrong length on reveal', async () => {
    const badKms: Kms = {
      keyId: 'test',
      wrap: (plaintext) => Promise.resolve(plaintext),
      unwrap: () => Promise.resolve(Buffer.alloc(16)),
    };
    const v = new EnvelopeVaultProvider(badKms);
    const { vaultRef } = await v.store({
      tenantId: 't',
      classification: 'pan',
      value: 'x',
      aad: 't:c:pan',
    });
    await expect(v.reveal({ tenantId: 't', vaultRef, aad: 't:c:pan' })).rejects.toThrow(/length/i);
  });
});
