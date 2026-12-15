import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { type Clock, systemClock } from '../clock.js';
import type { Kms } from './kms.js';

const TIMEOUT_MS = 5000;
/** Share of a sign-in token's lease after which the next call signs in again. */
const RENEW_AFTER = 0.8;

export type TransitAuth =
  | { kind: 'token'; token: string }
  | { kind: 'kubernetes'; role: string; mount: string; jwtPath: string };

export interface TransitKmsOptions {
  addr: string;
  keyName: string;
  auth: TransitAuth;
}

type KubernetesAuth = Extract<TransitAuth, { kind: 'kubernetes' }>;

interface SignIn {
  token: string;
  /** Epoch milliseconds from which the next call signs in again; null if the lease is 0. */
  renewAt: number | null;
}

/** What a token may hold to go into a request header: visible ASCII and nothing else. */
const TOKEN = /^[\x21-\x7e]+$/;

const encryptSchema = z.object({ data: z.object({ ciphertext: z.string() }) });
const decryptSchema = z.object({ data: z.object({ plaintext: z.string() }) });
const signInSchema = z.object({
  auth: z.object({ client_token: z.string().regex(TOKEN), lease_duration: z.number() }),
});

/**
 * A failure this client reports itself. Its message is a fixed text with at most a status
 * code: it never holds a token, an answer of the key service or its address.
 */
export class TransitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransitError';
  }
}

/** KMS backed by a HashiCorp Vault transit engine — the KEK never leaves Vault. */
export class TransitKms implements Kms {
  readonly keyId: string;
  private signedIn: SignIn | null = null;
  private signingIn: Promise<string> | null = null;

  constructor(
    private readonly options: TransitKmsOptions,
    private readonly clock: Clock = systemClock,
  ) {
    this.keyId = `transit:${options.keyName}`;
  }

  async wrap(plaintext: Buffer): Promise<Buffer> {
    const res = await this.call('encrypt', { plaintext: plaintext.toString('base64') });
    if (!res.ok) throw new TransitError(`transit encrypt failed (${res.status})`);
    const body = encryptSchema.parse(await res.json());
    return Buffer.from(body.data.ciphertext, 'utf8');
  }

  async unwrap(wrapped: Buffer, signal?: AbortSignal): Promise<Buffer> {
    const res = await this.call('decrypt', { ciphertext: wrapped.toString('utf8') }, signal);
    if (!res.ok) throw new TransitError(`transit decrypt failed (${res.status})`);
    const body = decryptSchema.parse(await res.json());
    return Buffer.from(body.data.plaintext, 'base64');
  }

  private async call(
    operation: 'encrypt' | 'decrypt',
    payload: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<Response> {
    const { auth } = this.options;
    if (auth.kind === 'token') return this.post(operation, payload, auth.token, signal);
    const cached = this.cachedToken();
    const res = await this.post(operation, payload, cached ?? (await this.signIn(auth)), signal);
    if (res.status !== 403 || cached === null) return res;
    // The key service no longer accepts the cached token: sign in again, unless another call
    // has done so since, and try once more.
    if (this.signedIn?.token === cached) this.signedIn = null;
    return this.post(operation, payload, this.cachedToken() ?? (await this.signIn(auth)), signal);
  }

  private post(
    operation: 'encrypt' | 'decrypt',
    payload: Record<string, string>,
    token: string,
    signal?: AbortSignal,
  ): Promise<Response> {
    return fetch(`${this.options.addr}/v1/transit/${operation}/${this.options.keyName}`, {
      method: 'POST',
      headers: { 'x-vault-token': token, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: signal ?? AbortSignal.timeout(TIMEOUT_MS),
    });
  }

  private cachedToken(): string | null {
    const signedIn = this.signedIn;
    if (!signedIn) return null;
    if (signedIn.renewAt !== null && this.clock().getTime() >= signedIn.renewAt) return null;
    return signedIn.token;
  }

  /** Concurrent calls share one sign-in. */
  private signIn(auth: KubernetesAuth): Promise<string> {
    this.signingIn ??= this.requestToken(auth).finally(() => {
      this.signingIn = null;
    });
    return this.signingIn;
  }

  private async requestToken(auth: KubernetesAuth): Promise<string> {
    // Projected service account tokens rotate, so the file is read at every sign-in.
    const jwt = (await readFile(auth.jwtPath, 'utf8')).trim();
    if (!TOKEN.test(jwt)) {
      throw new TransitError('transit sign-in failed (unexpected service account token)');
    }
    // The lease runs from when the key service issues the token, which is not before this.
    const startedAt = this.clock().getTime();
    const res = await fetch(`${this.options.addr}/v1/auth/${auth.mount}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role: auth.role, jwt }),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new TransitError(`transit sign-in failed (${res.status})`);
    // A parse error can quote what it read, and this answer holds the token.
    const answer = signInSchema.safeParse(await res.json().catch(() => null));
    if (!answer.success) throw new TransitError('transit sign-in failed (unexpected response)');
    const { client_token: token, lease_duration: lease } = answer.data.auth;
    this.signedIn = {
      token,
      renewAt: lease === 0 ? null : startedAt + lease * 1000 * RENEW_AFTER,
    };
    return token;
  }
}
