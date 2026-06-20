import type { Kms } from './kms.js';

export interface TransitKmsOptions {
  addr: string;
  token: string;
  keyName: string;
}

async function readJson<T>(res: Response): Promise<T> {
  const data: unknown = await res.json();
  return data as T;
}

/** KMS backed by a HashiCorp Vault transit engine — the KEK never leaves Vault. */
export class TransitKms implements Kms {
  readonly keyId: string;

  constructor(private readonly options: TransitKmsOptions) {
    this.keyId = `transit:${options.keyName}`;
  }

  private headers(): Record<string, string> {
    return { 'x-vault-token': this.options.token, 'content-type': 'application/json' };
  }

  async wrap(plaintext: Buffer): Promise<Buffer> {
    const res = await fetch(`${this.options.addr}/v1/transit/encrypt/${this.options.keyName}`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ plaintext: plaintext.toString('base64') }),
    });
    if (!res.ok) throw new Error(`transit encrypt failed (${res.status})`);
    const body = await readJson<{ data: { ciphertext: string } }>(res);
    return Buffer.from(body.data.ciphertext, 'utf8');
  }

  async unwrap(wrapped: Buffer): Promise<Buffer> {
    const res = await fetch(`${this.options.addr}/v1/transit/decrypt/${this.options.keyName}`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ ciphertext: wrapped.toString('utf8') }),
    });
    if (!res.ok) throw new Error(`transit decrypt failed (${res.status})`);
    const body = await readJson<{ data: { plaintext: string } }>(res);
    return Buffer.from(body.data.plaintext, 'base64');
  }
}
