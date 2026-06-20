/**
 * Transient store for the (encrypted) CVV reference, keyed by `${tenantId}:${cardId}`.
 *
 * The CVV itself is sealed by the vault provider; only its `vaultRef` lives here, under a
 * hard TTL. PCI: the CVV must never outlive its window. The Redis-backed implementation
 * (production) uses native key expiry; this in-memory implementation enforces it lazily.
 */
export interface CvvSession {
  vaultRef: string;
  expiresAt: Date;
}

export interface CvvStore {
  put(key: string, vaultRef: string, ttlSeconds: number, now: Date): Promise<Date>;
  get(key: string, now: Date): Promise<CvvSession | null>;
  delete(key: string): Promise<void>;
  ping(): Promise<boolean>;
}

export class InMemoryCvvStore implements CvvStore {
  private readonly sessions = new Map<string, CvvSession>();

  put(key: string, vaultRef: string, ttlSeconds: number, now: Date): Promise<Date> {
    const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);
    this.sessions.set(key, { vaultRef, expiresAt });
    return Promise.resolve(expiresAt);
  }

  get(key: string, now: Date): Promise<CvvSession | null> {
    const session = this.sessions.get(key);
    if (!session) return Promise.resolve(null);
    if (session.expiresAt.getTime() <= now.getTime()) {
      this.sessions.delete(key);
      return Promise.resolve(null);
    }
    return Promise.resolve({ ...session });
  }

  delete(key: string): Promise<void> {
    this.sessions.delete(key);
    return Promise.resolve();
  }

  ping(): Promise<boolean> {
    return Promise.resolve(true);
  }
}

export function cvvKey(tenantId: string, cardId: string): string {
  return `${tenantId}:${cardId}`;
}
