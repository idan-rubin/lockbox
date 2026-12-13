import type {
  ApiKeyRecord,
  CardRecord,
  CardVaultRef,
  MandateRecord,
  RevealTokenRecord,
  Store,
} from './types.js';

/**
 * In-memory store for development, tests, and CI. Single-threaded JS gives us trivially
 * atomic read-modify-write; the Postgres implementation reproduces these semantics with
 * tenant-scoped queries and conditional updates.
 */
export class InMemoryStore implements Store {
  private readonly apiKeys = new Map<string, ApiKeyRecord>();
  private readonly cards = new Map<string, CardRecord>();
  private readonly mandates = new Map<string, MandateRecord>();
  private readonly revealTokens = new Map<string, RevealTokenRecord>();

  findApiKeyByHash(keyHash: string): Promise<ApiKeyRecord | null> {
    return Promise.resolve(this.apiKeys.get(keyHash) ?? null);
  }

  insertApiKey(key: ApiKeyRecord): Promise<void> {
    this.apiKeys.set(key.keyHash, key);
    return Promise.resolve();
  }

  insertCard(card: CardRecord): Promise<void> {
    this.cards.set(card.id, { ...card });
    return Promise.resolve();
  }

  getCard(tenantId: string, userId: string, cardId: string): Promise<CardRecord | null> {
    const card = this.cards.get(cardId);
    if (!card || card.tenantId !== tenantId || card.userId !== userId || !card.isActive) {
      return Promise.resolve(null);
    }
    return Promise.resolve({ ...card });
  }

  getCardByIdForTenant(tenantId: string, cardId: string): Promise<CardRecord | null> {
    const card = this.cards.get(cardId);
    if (!card || card.tenantId !== tenantId || !card.isActive) {
      return Promise.resolve(null);
    }
    return Promise.resolve({ ...card });
  }

  listActiveCards(tenantId: string, userId: string): Promise<CardRecord[]> {
    const result = [...this.cards.values()]
      .filter((c) => c.tenantId === tenantId && c.userId === userId && c.isActive)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((c) => ({ ...c }));
    return Promise.resolve(result);
  }

  getDefaultCard(tenantId: string, userId: string): Promise<CardRecord | null> {
    const active = [...this.cards.values()].filter(
      (c) => c.tenantId === tenantId && c.userId === userId && c.isActive,
    );
    const def = active.find((c) => c.isDefault) ?? active[0] ?? null;
    return Promise.resolve(def ? { ...def } : null);
  }

  setDefaultCard(tenantId: string, userId: string, cardId: string): Promise<void> {
    for (const card of this.cards.values()) {
      if (card.tenantId === tenantId && card.userId === userId && card.isActive) {
        card.isDefault = card.id === cardId;
      }
    }
    return Promise.resolve();
  }

  deactivateCard(tenantId: string, userId: string, cardId: string): Promise<boolean> {
    const card = this.cards.get(cardId);
    if (!card || card.tenantId !== tenantId || card.userId !== userId || !card.isActive) {
      return Promise.resolve(false);
    }
    card.isActive = false;
    card.isDefault = false;
    card.vaultRef = '';
    card.updatedAt = new Date();
    return Promise.resolve(true);
  }

  listCardVaultRefs(afterId: string | null, limit: number): Promise<CardVaultRef[]> {
    const refs = [...this.cards.values()]
      .filter((card) => card.vaultRef !== '' && (afterId === null || card.id > afterId))
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .slice(0, limit)
      .map(({ id, tenantId, vaultRef }) => ({ id, tenantId, vaultRef }));
    return Promise.resolve(refs);
  }

  replaceCardVaultRef(
    tenantId: string,
    cardId: string,
    from: string,
    to: string,
  ): Promise<boolean> {
    const card = this.cards.get(cardId);
    if (!card || card.tenantId !== tenantId || card.vaultRef !== from) {
      return Promise.resolve(false);
    }
    card.vaultRef = to;
    return Promise.resolve(true);
  }

  insertMandate(mandate: MandateRecord): Promise<void> {
    this.mandates.set(mandate.id, { ...mandate });
    return Promise.resolve();
  }

  getMandate(tenantId: string, mandateId: string): Promise<MandateRecord | null> {
    const mandate = this.mandates.get(mandateId);
    if (!mandate || mandate.tenantId !== tenantId) {
      return Promise.resolve(null);
    }
    return Promise.resolve({ ...mandate });
  }

  consumeMandate(tenantId: string, mandateId: string, now: Date): Promise<MandateRecord | null> {
    const mandate = this.mandates.get(mandateId);
    if (!mandate || mandate.tenantId !== tenantId || mandate.consumedAt) {
      return Promise.resolve(null);
    }
    mandate.consumedAt = now;
    return Promise.resolve({ ...mandate });
  }

  insertRevealToken(token: RevealTokenRecord): Promise<void> {
    this.revealTokens.set(token.tokenHash, { ...token });
    return Promise.resolve();
  }

  getRevealToken(tokenHash: string): Promise<RevealTokenRecord | null> {
    const token = this.revealTokens.get(tokenHash);
    return Promise.resolve(token ? { ...token } : null);
  }

  consumeRevealToken(
    tokenHash: string,
    userId: string,
    now: Date,
  ): Promise<RevealTokenRecord | null> {
    const token = this.revealTokens.get(tokenHash);
    if (
      !token ||
      token.userId !== userId ||
      token.consumedAt ||
      token.expiresAt.getTime() <= now.getTime()
    ) {
      return Promise.resolve(null);
    }
    token.consumedAt = now;
    return Promise.resolve({ ...token });
  }

  ping(): Promise<boolean> {
    return Promise.resolve(true);
  }
}
