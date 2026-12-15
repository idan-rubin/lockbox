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
const TAG_LEN = 16;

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

/** The nonce and tag of a record, once both have the sizes this vault writes. */
function nonceAndTag(bundle: Bundle): { iv: Buffer; tag: Buffer } {
  const iv = Buffer.from(bundle.i, 'base64');
  const tag = Buffer.from(bundle.t, 'base64');
  // GCM accepts other nonce sizes and shorter tags; this vault only ever writes these two.
  if (iv.length !== IV_LEN || tag.length !== TAG_LEN) {
    throw new Error('Vault bundle has an unexpected nonce or tag length');
  }
  return { iv, tag };
}

/**
 * Envelope-encryption vault provider.
 *
 * Each secret gets a fresh random DEK; the value is sealed with AES-256-GCM under that
 * DEK (with optional AAD binding), and the DEK is wrapped by the KMS KEK. The returned
 * `vaultRef` is self-contained: it holds the ciphertext and the wrapped DEK together, so the
 * plaintext never lives at rest in our DB. Deleting a record removes the stored ciphertext
 * and its wrapped key in one ordinary delete of that reference.
 */
export class EnvelopeVaultProvider implements VaultProvider, RewrappableVault {
  readonly name = 'envelope';

  constructor(
    private readonly kms: Kms,
    /** Keys that wrapped earlier records. They only unwrap; new records use `kms`. */
    private readonly previous: readonly Kms[] = [],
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
    return { value: (await this.open(input)).toString('utf8') };
  }

  wrappingKey(vaultRef: string): WrappingKey {
    let id: unknown;
    try {
      id = deserialize(vaultRef).k;
    } catch {
      return { id: null, state: 'unknown' };
    }
    if (typeof id !== 'string') return { id: null, state: 'unknown' };
    if (id === this.kms.keyId) return { id, state: 'current' };
    return { id, state: this.previous.some((kms) => kms.keyId === id) ? 'previous' : 'unknown' };
  }

  async verify(input: RevealInput): Promise<void> {
    (await this.open(input)).fill(0);
  }

  async verifyCurrentKey(): Promise<void> {
    const dek = randomBytes(32);
    const unwrapped = await this.kms.unwrap(await this.kms.wrap(dek));
    if (!unwrapped.equals(dek)) {
      throw new Error('The current key did not return the data key it wrapped');
    }
  }

  async verifyDataKey(vaultRef: string): Promise<void> {
    (await this.unwrapDek(deserialize(vaultRef))).fill(0);
  }

  async rewrap(vaultRef: string): Promise<{ vaultRef: string }> {
    const bundle = deserialize(vaultRef);
    if (bundle.k === this.kms.keyId) return { vaultRef };
    nonceAndTag(bundle);
    const dek = await this.unwrapDek(bundle);
    const wrappedDek = await this.kms.wrap(dek);
    return {
      vaultRef: serialize({ ...bundle, k: this.kms.keyId, w: wrappedDek.toString('base64') }),
    };
  }

  private async unwrapDek(bundle: Bundle, signal?: AbortSignal): Promise<Buffer> {
    if (bundle.v !== VERSION) throw new Error(`Unsupported vault bundle version ${bundle.v}`);
    const kms = [this.kms, ...this.previous].find((candidate) => candidate.keyId === bundle.k);
    if (!kms) throw new Error('Vault bundle was wrapped by a different key');
    const dek = await kms.unwrap(Buffer.from(bundle.w, 'base64'), signal);
    // AES-256 needs a 32-byte key; fail clearly instead of an opaque OpenSSL error.
    if (dek.length !== 32) throw new Error('Unwrapped DEK has an unexpected length');
    return dek;
  }

  private async open(input: RevealInput): Promise<Buffer> {
    if (!input.aad) throw new Error('AAD is required for envelope decryption');
    const bundle = deserialize(input.vaultRef);
    const { iv, tag } = nonceAndTag(bundle);
    const dek = await this.unwrapDek(bundle, input.signal);
    const decipher = createDecipheriv('aes-256-gcm', dek, iv, { authTagLength: TAG_LEN });
    decipher.setAAD(Buffer.from(input.aad, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(Buffer.from(bundle.c, 'base64')), decipher.final()]);
  }

  delete(_input: DeleteInput): Promise<void> {
    // The reference holds the ciphertext and its wrapped key; the store removes both when it
    // clears the stored reference. Nothing external to remove.
    return Promise.resolve();
  }

  health(): Promise<{ ok: boolean }> {
    return Promise.resolve({ ok: true });
  }
}
