import { createCipheriv, randomBytes } from 'node:crypto';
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

type Field = 'c' | 'w' | 'i' | 't';

function bundle(vaultRef: string): Record<Field, string> {
  return JSON.parse(Buffer.from(vaultRef, 'base64url').toString('utf8')) as Record<Field, string>;
}

function reference(fields: Record<Field, string>): string {
  return Buffer.from(JSON.stringify(fields), 'utf8').toString('base64url');
}

function tamper(vaultRef: string, field: Field = 'c'): string {
  const tampered = bundle(vaultRef);
  const bytes = Buffer.from(tampered[field], 'base64');
  bytes[0] = (bytes[0] ?? 0) ^ 0xff;
  tampered[field] = bytes.toString('base64');
  return reference(tampered);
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

describe('EnvelopeVaultProvider nonce and tag sizes', () => {
  // Hands the data key back as its own wrapping, so a test can seal a record itself.
  const plainKms: Kms = {
    keyId: 'test',
    wrap: (plaintext) => Promise.resolve(Buffer.from(plaintext)),
    unwrap: (wrapped) => Promise.resolve(Buffer.from(wrapped)),
  };

  it('rejects a record whose tag is not 16 bytes', async () => {
    const record = bundle((await vault.store(pan)).vaultRef);
    record.t = Buffer.from(record.t, 'base64').subarray(0, 4).toString('base64');
    await expect(
      vault.reveal({ tenantId: 't', vaultRef: reference(record), aad: pan.aad }),
    ).rejects.toThrow(/unexpected nonce or tag length/);
  });

  it('rejects a record whose nonce is not 12 bytes', async () => {
    const v = new EnvelopeVaultProvider(plainKms);
    const record = bundle((await v.store(pan)).vaultRef);
    const nonce = randomBytes(16);
    const cipher = createCipheriv('aes-256-gcm', Buffer.from(record.w, 'base64'), nonce);
    cipher.setAAD(Buffer.from(pan.aad, 'utf8'));
    record.c = Buffer.concat([cipher.update(pan.value, 'utf8'), cipher.final()]).toString('base64');
    record.t = cipher.getAuthTag().toString('base64');
    record.i = nonce.toString('base64');
    await expect(
      v.reveal({ tenantId: 't', vaultRef: reference(record), aad: pan.aad }),
    ).rejects.toThrow(/unexpected nonce or tag length/);
  });
});

describe('EnvelopeVaultProvider with a previous key', () => {
  const oldKms = new LocalKms('old', 'old-secret');
  const newKms = new LocalKms('new', 'new-secret');
  const before = new EnvelopeVaultProvider(oldKms);
  const current = new EnvelopeVaultProvider(newKms, [oldKms]);

  it('reveals a record wrapped by the previous key', async () => {
    const { vaultRef } = await before.store(pan);
    const { value } = await current.reveal({ tenantId: 't', vaultRef, aad: pan.aad });
    expect(value).toBe(pan.value);
  });

  it('reports which key wrapped a record', async () => {
    const other = new EnvelopeVaultProvider(new LocalKms('other', 'other-secret'));
    const wrappedBy = async (vault: EnvelopeVaultProvider) =>
      current.wrappingKey((await vault.store(pan)).vaultRef);
    expect(await wrappedBy(current)).toEqual({ id: 'new', state: 'current' });
    expect(await wrappedBy(before)).toEqual({ id: 'old', state: 'previous' });
    expect(await wrappedBy(other)).toEqual({ id: 'other', state: 'unknown' });
    expect(current.wrappingKey('not-a-reference')).toEqual({ id: null, state: 'unknown' });
  });

  it('verifies a record without returning it', async () => {
    const { vaultRef } = await before.store(pan);
    await expect(
      current.verify({ tenantId: 't', vaultRef, aad: pan.aad }),
    ).resolves.toBeUndefined();
    await expect(
      current.verify({ tenantId: 't', vaultRef: tamper(vaultRef), aad: pan.aad }),
    ).rejects.toThrow();
  });

  it('rewraps a record under the current key and leaves its ciphertext alone', async () => {
    const old = await before.store(pan);
    const { vaultRef } = await current.rewrap(old.vaultRef);
    expect(bundle(vaultRef).c).toBe(bundle(old.vaultRef).c);
    const currentOnly = new EnvelopeVaultProvider(newKms);
    const { value } = await currentOnly.reveal({ tenantId: 't', vaultRef, aad: pan.aad });
    expect(value).toBe(pan.value);
  });

  it('leaves a record already on the current key as it is', async () => {
    const { vaultRef } = await current.store(pan);
    expect((await current.rewrap(vaultRef)).vaultRef).toBe(vaultRef);
  });
});

describe('EnvelopeVaultProvider.verifyDataKey', () => {
  const oldKms = new LocalKms('old', 'old-secret');
  const before = new EnvelopeVaultProvider(oldKms);
  const current = new EnvelopeVaultProvider(new LocalKms('new', 'new-secret'), [oldKms]);

  it('resolves for records wrapped by the current and by the previous key', async () => {
    await expect(
      current.verifyDataKey((await current.store(pan)).vaultRef),
    ).resolves.toBeUndefined();
    await expect(
      current.verifyDataKey((await before.store(pan)).vaultRef),
    ).resolves.toBeUndefined();
  });

  it('rejects when the key has the right name and the wrong secret', async () => {
    const { vaultRef } = await vault.store(pan);
    const wrongSecret = new EnvelopeVaultProvider(new LocalKms('test', 'not-the-test-secret'));
    await expect(wrongSecret.verifyDataKey(vaultRef)).rejects.toThrow();
    const wrongPrevious = new EnvelopeVaultProvider(new LocalKms('new', 'new-secret'), [
      new LocalKms('test', 'not-the-test-secret'),
    ]);
    await expect(wrongPrevious.verifyDataKey(vaultRef)).rejects.toThrow();
  });

  it('rejects a record wrapped by a key it does not hold', async () => {
    const other = new EnvelopeVaultProvider(new LocalKms('other', 'other-secret'));
    const { vaultRef } = await other.store(pan);
    await expect(current.verifyDataKey(vaultRef)).rejects.toThrow(/different key/);
  });

  it('rejects when the wrapped data key is damaged', async () => {
    const { vaultRef } = await before.store(pan);
    await expect(current.verifyDataKey(tamper(vaultRef, 'w'))).rejects.toThrow();
  });

  it('resolves when only the payload is damaged', async () => {
    const damaged = tamper((await before.store(pan)).vaultRef);
    await expect(
      current.verify({ tenantId: 't', vaultRef: damaged, aad: pan.aad }),
    ).rejects.toThrow();
    await expect(current.verifyDataKey(damaged)).resolves.toBeUndefined();
  });

  it('rejects a reference that does not parse', async () => {
    await expect(current.verifyDataKey('not-a-reference')).rejects.toThrow();
  });

  it('zeroes the data key it unwrapped', async () => {
    const unwrapped = Buffer.alloc(32, 7);
    const kms: Kms = {
      keyId: 'test',
      wrap: (plaintext) => Promise.resolve(Buffer.from(plaintext)),
      unwrap: () => Promise.resolve(unwrapped),
    };
    const v = new EnvelopeVaultProvider(kms);
    await v.verifyDataKey((await v.store(pan)).vaultRef);
    expect(unwrapped.equals(Buffer.alloc(32))).toBe(true);
  });
});

describe('EnvelopeVaultProvider.verifyCurrentKey', () => {
  const working = new LocalKms('new', 'new-secret');

  it('resolves when the current key unwraps what it wrapped', async () => {
    await expect(new EnvelopeVaultProvider(working).verifyCurrentKey()).resolves.toBeUndefined();
  });

  it('wraps a fresh 32-byte data key on every call', async () => {
    const wrapped: Buffer[] = [];
    const kms: Kms = {
      keyId: 'new',
      wrap: (plaintext) => {
        wrapped.push(Buffer.from(plaintext));
        return Promise.resolve(Buffer.from(plaintext));
      },
      unwrap: (data) => Promise.resolve(Buffer.from(data)),
    };
    const v = new EnvelopeVaultProvider(kms);
    await v.verifyCurrentKey();
    await v.verifyCurrentKey();
    expect(wrapped.map((key) => key.length)).toEqual([32, 32]);
    expect(wrapped[0]?.equals(wrapped[1] ?? Buffer.alloc(0))).toBe(false);
  });

  it('rejects when the KMS cannot unwrap what it wrapped', async () => {
    const kms: Kms = {
      keyId: 'new',
      wrap: (plaintext) => working.wrap(plaintext),
      unwrap: () => Promise.reject(new Error('transit decrypt failed (403)')),
    };
    await expect(new EnvelopeVaultProvider(kms).verifyCurrentKey()).rejects.toThrow(
      /transit decrypt failed/,
    );
  });

  it('rejects when the KMS cannot wrap', async () => {
    const kms: Kms = {
      keyId: 'new',
      wrap: () => Promise.reject(new Error('transit encrypt failed (403)')),
      unwrap: (wrapped) => working.unwrap(wrapped),
    };
    await expect(new EnvelopeVaultProvider(kms).verifyCurrentKey()).rejects.toThrow(
      /transit encrypt failed/,
    );
  });

  it('rejects when the KMS returns other bytes than it wrapped', async () => {
    const kms: Kms = {
      keyId: 'new',
      wrap: (plaintext) => working.wrap(plaintext),
      unwrap: () => Promise.resolve(Buffer.alloc(32, 1)),
    };
    await expect(new EnvelopeVaultProvider(kms).verifyCurrentKey()).rejects.toThrow(
      /did not return the data key/,
    );
  });

  it('checks the current key only, not a previous one', async () => {
    const broken: Kms = {
      keyId: 'new',
      wrap: (plaintext) => working.wrap(plaintext),
      unwrap: () => Promise.reject(new Error('transit decrypt failed (403)')),
    };
    const v = new EnvelopeVaultProvider(broken, [new LocalKms('old', 'old-secret')]);
    await expect(v.verifyCurrentKey()).rejects.toThrow(/transit decrypt failed/);
  });
});
