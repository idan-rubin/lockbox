import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';

/**
 * Key-management abstraction. Wraps/unwraps per-secret data-encryption keys (DEKs)
 * with a key-encryption key (KEK) that never leaves the KMS boundary.
 *
 * In production this is backed by a managed KMS/HSM (non-exportable KEK). `LocalKms`
 * is for development, tests, and CI ONLY — it derives a KEK from configured material.
 */
export interface Kms {
  readonly keyId: string;
  wrap(plaintext: Buffer): Promise<Buffer>;
  unwrap(wrapped: Buffer, signal?: AbortSignal): Promise<Buffer>;
}

const KEK_SALT = Buffer.from('lockbox.kms.kek.v1');
const IV_LEN = 12;
const TAG_LEN = 16;

/** Development/test KMS. NOT for production key custody. */
export class LocalKms implements Kms {
  private readonly kek: Buffer;

  constructor(
    readonly keyId: string,
    secret: string,
  ) {
    this.kek = scryptSync(secret, KEK_SALT, 32);
  }

  wrap(plaintext: Buffer): Promise<Buffer> {
    const iv = randomBytes(IV_LEN);
    const cipher = createCipheriv('aes-256-gcm', this.kek, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Promise.resolve(Buffer.concat([iv, tag, ciphertext]));
  }

  unwrap(wrapped: Buffer): Promise<Buffer> {
    const iv = wrapped.subarray(0, IV_LEN);
    const tag = wrapped.subarray(IV_LEN, IV_LEN + TAG_LEN);
    // Too short to hold both: GCM would otherwise accept the shorter tag that is left.
    if (iv.length !== IV_LEN || tag.length !== TAG_LEN) {
      throw new Error('Wrapped key has an unexpected nonce or tag length');
    }
    const ciphertext = wrapped.subarray(IV_LEN + TAG_LEN);
    const decipher = createDecipheriv('aes-256-gcm', this.kek, iv, { authTagLength: TAG_LEN });
    decipher.setAuthTag(tag);
    return Promise.resolve(Buffer.concat([decipher.update(ciphertext), decipher.final()]));
  }
}
