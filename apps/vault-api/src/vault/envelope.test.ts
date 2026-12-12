import { describe, expect, it } from 'vitest';
import { type Kms, LocalKms } from '../crypto/kms.js';
import { EnvelopeVaultProvider } from './envelope.js';

const vault = new EnvelopeVaultProvider(new LocalKms('test', 'test-secret'));

const pan = {
  tenantId: 't',
  classification: 'pan',
  value: '4242424242424242',
  aad: 't:c:pan',
} as const;

function bundle(vaultRef: string): { c: string } {
  return JSON.parse(Buffer.from(vaultRef, 'base64url').toString('utf8')) as { c: string };
}

function tamper(vaultRef: string): string {
  const tampered = bundle(vaultRef);
  const ciphertext = Buffer.from(tampered.c, 'base64');
  ciphertext[0] = (ciphertext[0] ?? 0) ^ 0xff;
  tampered.c = ciphertext.toString('base64');
  return Buffer.from(JSON.stringify(tampered), 'utf8').toString('base64url');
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

  it('refuses a record wrapped by a key it does not hold', async () => {
    const other = new EnvelopeVaultProvider(new LocalKms('other', 'other-secret'));
    const { vaultRef } = await other.store(pan);
    await expect(vault.reveal({ tenantId: 't', vaultRef, aad: pan.aad })).rejects.toThrow(
      /different key/,
    );
  });
});

describe('EnvelopeVaultProvider with a previous key', () => {
  const oldKms = new LocalKms('old', 'old-secret');
  const newKms = new LocalKms('new', 'new-secret');
  const before = new EnvelopeVaultProvider(oldKms);
  const current = new EnvelopeVaultProvider(newKms, [oldKms]);

  it.fails('reveals a record wrapped by the previous key', async () => {
    const { vaultRef } = await before.store(pan);
    const { value } = await current.reveal({ tenantId: 't', vaultRef, aad: pan.aad });
    expect(value).toBe(pan.value);
  });

  it.fails('reports which key wrapped a record', async () => {
    const other = new EnvelopeVaultProvider(new LocalKms('other', 'other-secret'));
    const wrappedBy = async (vault: EnvelopeVaultProvider) =>
      current.wrappingKey((await vault.store(pan)).vaultRef);
    expect(await wrappedBy(current)).toEqual({ id: 'new', state: 'current' });
    expect(await wrappedBy(before)).toEqual({ id: 'old', state: 'previous' });
    expect(await wrappedBy(other)).toEqual({ id: 'other', state: 'unknown' });
    expect(current.wrappingKey('not-a-reference')).toEqual({ id: null, state: 'unknown' });
  });

  it.fails('verifies a record without returning it', async () => {
    const { vaultRef } = await before.store(pan);
    await expect(
      current.verify({ tenantId: 't', vaultRef, aad: pan.aad }),
    ).resolves.toBeUndefined();
    await expect(
      current.verify({ tenantId: 't', vaultRef: tamper(vaultRef), aad: pan.aad }),
    ).rejects.toThrow();
  });

  it.fails('rewraps a record under the current key and leaves its ciphertext alone', async () => {
    const old = await before.store(pan);
    const { vaultRef } = await current.rewrap(old.vaultRef);
    expect(bundle(vaultRef).c).toBe(bundle(old.vaultRef).c);
    const currentOnly = new EnvelopeVaultProvider(newKms);
    const { value } = await currentOnly.reveal({ tenantId: 't', vaultRef, aad: pan.aad });
    expect(value).toBe(pan.value);
  });

  it.fails('leaves a record already on the current key as it is', async () => {
    const { vaultRef } = await current.store(pan);
    expect((await current.rewrap(vaultRef)).vaultRef).toBe(vaultRef);
  });
});
