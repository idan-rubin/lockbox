import type { WalletPaymentMethod } from '@lockbox/types';

export interface LockboxClientOptions {
  /** Base URL of the vault API. */
  apiUrl: string;
  publicKey: string;
  userId: string;
}

async function readJson<T>(res: Response): Promise<T> {
  const data: unknown = await res.json();
  return data as T;
}

async function failure(res: Response, fallback: string): Promise<Error> {
  try {
    const body = await readJson<{ error?: { code?: string; message?: string } }>(res);
    return new Error(body.error?.message ?? body.error?.code ?? fallback);
  } catch {
    return new Error(fallback);
  }
}

/**
 * REST client for the non-sensitive wallet operations used by `useLockbox`:
 * listing saved cards and managing default/removal. Card data never flows through here —
 * that goes directly from the hosted-fields iframe to the vault.
 */
export class LockboxClient {
  constructor(private readonly options: LockboxClientOptions) {}

  private headers(): HeadersInit {
    return { 'x-public-key': this.options.publicKey, 'x-user-id': this.options.userId };
  }

  async listPaymentMethods(): Promise<WalletPaymentMethod[]> {
    const res = await fetch(`${this.options.apiUrl}/api/v2/wallet/payment-methods`, {
      headers: this.headers(),
    });
    if (!res.ok) throw await failure(res, 'Failed to load saved cards');
    return readJson<WalletPaymentMethod[]>(res);
  }

  async deleteCard(cardId: string): Promise<void> {
    const res = await fetch(
      `${this.options.apiUrl}/api/iframe/cards/${encodeURIComponent(cardId)}`,
      {
        method: 'DELETE',
        headers: this.headers(),
      },
    );
    if (!res.ok) throw await failure(res, 'Failed to remove card');
  }

  async setDefault(cardId: string): Promise<void> {
    const res = await fetch(
      `${this.options.apiUrl}/api/iframe/cards/${encodeURIComponent(cardId)}/default`,
      { method: 'POST', headers: this.headers() },
    );
    if (!res.ok) throw await failure(res, 'Failed to set default card');
  }
}
