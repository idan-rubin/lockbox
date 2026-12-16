import { z } from 'zod';
import {
  UnconfirmedVaultWrite,
  type DeleteInput,
  type RevealInput,
  type StoreInput,
  type VaultProvider,
} from './provider.js';

const TIMEOUT_MS = 5000;

const connectionFailures = new Set([
  'EAI_AGAIN',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'UND_ERR_CONNECT_TIMEOUT',
]);

function failedBeforeConnect(cause: unknown): boolean {
  if (cause instanceof AggregateError) {
    return cause.errors.length > 0 && cause.errors.every(failedBeforeConnect);
  }
  if (!cause || typeof cause !== 'object' || !('code' in cause)) return false;
  if ('syscall' in cause) {
    return cause.syscall === 'connect' || cause.syscall === 'getaddrinfo';
  }
  return typeof cause.code === 'string' && connectionFailures.has(cause.code);
}

const storeSchema = z.object({ id: z.string().min(1) });
const revealSchema = z.object({ value: z.string() });

export interface ProviderBackedVaultOptions {
  baseUrl: string;
  token: string;
}

/**
 * Delegates secret custody to a configured, compliant cloud vault service over HTTP. The
 * concrete provider is selected per environment and is intentionally unnamed here; only an
 * opaque reference is ever persisted in our database, minimizing storage-side PCI scope.
 */
export class ProviderBackedVault implements VaultProvider {
  readonly name = 'provider-backed';
  readonly storesExternally = true;

  constructor(private readonly options: ProviderBackedVaultOptions) {}

  private headers(): Record<string, string> {
    return {
      authorization: `Bearer ${this.options.token}`,
      'content-type': 'application/json',
    };
  }

  async store(input: StoreInput): Promise<{ vaultRef: string }> {
    if (!input.aad) throw new Error('AAD is required for provider-backed storage');
    const res = await fetch(`${this.options.baseUrl}/v1/secrets`, {
      method: 'POST',
      headers: input.idempotencyKey
        ? { ...this.headers(), 'idempotency-key': input.idempotencyKey }
        : this.headers(),
      body: JSON.stringify({
        tenant_id: input.tenantId,
        classification: input.classification,
        value: input.value,
        aad: input.aad,
        ttl_seconds: input.ttlSeconds,
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    }).catch((err: unknown) => {
      if (err instanceof Error && failedBeforeConnect(err.cause)) {
        throw new Error('Vault connection failed');
      }
      throw new UnconfirmedVaultWrite('Vault store response unavailable');
    });
    if (!res.ok) {
      const message = `Vault store failed (${res.status})`;
      if (res.status >= 500 || res.status === 408) throw new UnconfirmedVaultWrite(message);
      throw new Error(message);
    }
    try {
      return { vaultRef: storeSchema.parse(await res.json()).id };
    } catch {
      throw new UnconfirmedVaultWrite('Invalid vault store response');
    }
  }

  async reveal(input: RevealInput): Promise<{ value: string }> {
    if (!input.aad) throw new Error('AAD is required for provider-backed reveal');
    const res = await fetch(
      `${this.options.baseUrl}/v1/secrets/${encodeURIComponent(input.vaultRef)}/reveal`,
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({ tenant_id: input.tenantId, aad: input.aad }),
        redirect: 'error',
        signal: input.signal ?? AbortSignal.timeout(TIMEOUT_MS),
      },
    );
    if (!res.ok) throw new Error(`Vault reveal failed (${res.status})`);
    return { value: revealSchema.parse(await res.json()).value };
  }

  async delete(input: DeleteInput): Promise<void> {
    const res = await fetch(
      `${this.options.baseUrl}/v1/secrets/${encodeURIComponent(input.vaultRef)}`,
      {
        method: 'DELETE',
        headers: this.headers(),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
    );
    if (!res.ok && res.status !== 404) throw new Error(`Vault delete failed (${res.status})`);
  }

  async health(): Promise<{ ok: boolean }> {
    try {
      const res = await fetch(`${this.options.baseUrl}/health`, {
        headers: this.headers(),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      return { ok: res.ok };
    } catch {
      return { ok: false };
    }
  }
}
