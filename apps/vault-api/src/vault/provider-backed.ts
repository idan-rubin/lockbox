import type { DeleteInput, RevealInput, StoreInput, VaultProvider } from './provider.js';

export interface ProviderBackedVaultOptions {
  baseUrl: string;
  token: string;
}

async function readJson<T>(res: Response): Promise<T> {
  const data: unknown = await res.json();
  return data as T;
}

/**
 * Delegates secret custody to a configured, compliant cloud vault service over HTTP. The
 * concrete provider is selected per environment and is intentionally unnamed here; only an
 * opaque reference is ever persisted in our database, minimizing storage-side PCI scope.
 */
export class ProviderBackedVault implements VaultProvider {
  readonly name = 'provider-backed';

  constructor(private readonly options: ProviderBackedVaultOptions) {}

  private headers(): Record<string, string> {
    return {
      authorization: `Bearer ${this.options.token}`,
      'content-type': 'application/json',
    };
  }

  async store(input: StoreInput): Promise<{ vaultRef: string }> {
    const res = await fetch(`${this.options.baseUrl}/v1/secrets`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({
        tenant_id: input.tenantId,
        classification: input.classification,
        value: input.value,
        aad: input.aad,
        ttl_seconds: input.ttlSeconds,
      }),
    });
    if (!res.ok) throw new Error(`Vault store failed (${res.status})`);
    const body = await readJson<{ id: string }>(res);
    return { vaultRef: body.id };
  }

  async reveal(input: RevealInput): Promise<{ value: string }> {
    const res = await fetch(
      `${this.options.baseUrl}/v1/secrets/${encodeURIComponent(input.vaultRef)}/reveal`,
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({ tenant_id: input.tenantId, aad: input.aad }),
      },
    );
    if (!res.ok) throw new Error(`Vault reveal failed (${res.status})`);
    const body = await readJson<{ value: string }>(res);
    return { value: body.value };
  }

  async delete(input: DeleteInput): Promise<void> {
    const res = await fetch(
      `${this.options.baseUrl}/v1/secrets/${encodeURIComponent(input.vaultRef)}`,
      { method: 'DELETE', headers: this.headers() },
    );
    if (!res.ok && res.status !== 404) throw new Error(`Vault delete failed (${res.status})`);
  }

  async health(): Promise<{ ok: boolean }> {
    try {
      const res = await fetch(`${this.options.baseUrl}/health`, { headers: this.headers() });
      return { ok: res.ok };
    } catch {
      return { ok: false };
    }
  }
}
