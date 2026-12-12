import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { Kms } from '../crypto/kms.js';
import type {
  DeleteInput,
  RevealInput,
  RewrappableVault,
  StoreInput,
  VaultProvider,
  WrappingKey,
} from './provider.js';

const VERSION = 1;
const IV_LEN = 12;

interface Bundle {
  v: number;
  /** KMS key id used to wrap the DEK. */
  k: string;
  /** wrapped DEK (base64) */
  w: string;
  /** iv (base64) */
  i: string;
  /** auth tag (base64) */
  t: string;
  /** ciphertext (base64) */
  c: string;
}

function serialize(bundle: Bundle): string {
  return Buffer.from(JSON.stringify(bundle), 'utf8').toString('base64url');
}

function deserialize(vaultRef: string): Bundle {
  const parsed: unknown = JSON.parse(Buffer.from(vaultRef, 'base64url').toString('utf8'));
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    typeof (parsed as Bundle).c !== 'string' ||
    typeof (parsed as Bundle).w !== 'string'
  ) {
    throw new Error('Malformed vault reference');
  }
  return parsed as Bundle;
}

/**
 * Envelope-encryption vault provider.
 *
 * Each secret gets a fresh random DEK; the value is sealed with AES-256-GCM under that
 * DEK (with optional AAD binding), and the DEK is wrapped by the KMS KEK. The returned
 * `vaultRef` is self-contained ciphertext — the plaintext never lives at rest in our DB,
 * and crypto-shredding a record (dropping the row) makes it unrecoverable.
 */
export class EnvelopeVaultProvider implements VaultProvider, RewrappableVault {
  readonly name = 'envelope';

  constructor(
    private readonly kms: Kms,
    _previous: readonly Kms[] = [],
  ) {}

  async store(input: StoreInput): Promise<{ vaultRef: string }> {
    if (!input.aad) throw new Error('AAD is required for envelope encryption');
    const dek = randomBytes(32);
    const iv = randomBytes(IV_LEN);
    const cipher = createCipheriv('aes-256-gcm', dek, iv);
    cipher.setAAD(Buffer.from(input.aad, 'utf8'));
    const ciphertext = Buffer.concat([
      cipher.update(Buffer.from(input.value, 'utf8')),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    const wrappedDek = await this.kms.wrap(dek);

    return {
      vaultRef: serialize({
        v: VERSION,
        k: this.kms.keyId,
        w: wrappedDek.toString('base64'),
        i: iv.toString('base64'),
        t: tag.toString('base64'),
        c: ciphertext.toString('base64'),
      }),
    };
  }

  async reveal(input: RevealInput): Promise<{ value: string }> {
    if (!input.aad) throw new Error('AAD is required for envelope decryption');
    const bundle = deserialize(input.vaultRef);
    if (bundle.v !== VERSION) throw new Error(`Unsupported vault bundle version ${bundle.v}`);
    if (bundle.k !== this.kms.keyId) throw new Error('Vault bundle was wrapped by a different key');
    const dek = await this.kms.unwrap(Buffer.from(bundle.w, 'base64'));
    // AES-256 needs a 32-byte key; fail clearly instead of an opaque OpenSSL error.
    if (dek.length !== 32) throw new Error('Unwrapped DEK has an unexpected length');
    const decipher = createDecipheriv('aes-256-gcm', dek, Buffer.from(bundle.i, 'base64'));
    decipher.setAAD(Buffer.from(input.aad, 'utf8'));
    decipher.setAuthTag(Buffer.from(bundle.t, 'base64'));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(bundle.c, 'base64')),
      decipher.final(),
    ]);
    return { value: plaintext.toString('utf8') };
  }

  wrappingKey(_vaultRef: string): WrappingKey {
    throw new Error('not implemented');
  }

  verify(_input: RevealInput): Promise<void> {
    return Promise.reject(new Error('not implemented'));
  }

  rewrap(_vaultRef: string): Promise<{ vaultRef: string }> {
    return Promise.reject(new Error('not implemented'));
  }

  delete(_input: DeleteInput): Promise<void> {
    // The envelope reference is self-contained; deletion happens by dropping the owning
    // row (crypto-shred). Nothing external to remove.
    return Promise.resolve();
  }

  health(): Promise<{ ok: boolean }> {
    return Promise.resolve({ ok: true });
  }
}
