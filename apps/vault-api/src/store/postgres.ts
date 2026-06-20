import { and, asc, desc, eq, isNull } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { apiKeys, cards, mandates, revealTokens } from '../db/schema.js';
import type {
  ApiKeyKind,
  ApiKeyRecord,
  CardRecord,
  MandateRecord,
  RevealTokenRecord,
  Store,
} from './types.js';

/** Postgres (Drizzle) implementation of the store. Every query is tenant-scoped. */
export class PostgresStore implements Store {
  constructor(private readonly db: Database) {}

  async findApiKeyByHash(keyHash: string): Promise<ApiKeyRecord | null> {
    const rows = await this.db
      .select()
      .from(apiKeys)
      .where(and(eq(apiKeys.keyHash, keyHash), isNull(apiKeys.revokedAt)))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    return {
      id: row.id,
      tenantId: row.tenantId,
      kind: row.kind as ApiKeyKind,
      keyHash: row.keyHash,
      mode: row.mode,
    };
  }

  async insertApiKey(key: ApiKeyRecord): Promise<void> {
    await this.db.insert(apiKeys).values({
      id: key.id,
      tenantId: key.tenantId,
      kind: key.kind,
      keyHash: key.keyHash,
      mode: key.mode,
    });
  }

  async insertCard(card: CardRecord): Promise<void> {
    await this.db.insert(cards).values(card);
  }

  async getCard(tenantId: string, userId: string, cardId: string): Promise<CardRecord | null> {
    const rows = await this.db
      .select()
      .from(cards)
      .where(
        and(
          eq(cards.id, cardId),
          eq(cards.tenantId, tenantId),
          eq(cards.userId, userId),
          eq(cards.isActive, true),
        ),
      )
      .limit(1);
    return rows[0] ?? null;
  }

  async getCardByIdForTenant(tenantId: string, cardId: string): Promise<CardRecord | null> {
    const rows = await this.db
      .select()
      .from(cards)
      .where(and(eq(cards.id, cardId), eq(cards.tenantId, tenantId), eq(cards.isActive, true)))
      .limit(1);
    return rows[0] ?? null;
  }

  async listActiveCards(tenantId: string, userId: string): Promise<CardRecord[]> {
    return this.db
      .select()
      .from(cards)
      .where(and(eq(cards.tenantId, tenantId), eq(cards.userId, userId), eq(cards.isActive, true)))
      .orderBy(asc(cards.createdAt));
  }

  async getDefaultCard(tenantId: string, userId: string): Promise<CardRecord | null> {
    const rows = await this.db
      .select()
      .from(cards)
      .where(and(eq(cards.tenantId, tenantId), eq(cards.userId, userId), eq(cards.isActive, true)))
      .orderBy(desc(cards.isDefault), asc(cards.createdAt))
      .limit(1);
    return rows[0] ?? null;
  }

  async setDefaultCard(tenantId: string, userId: string, cardId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx
        .update(cards)
        .set({ isDefault: false })
        .where(and(eq(cards.tenantId, tenantId), eq(cards.userId, userId)));
      await tx
        .update(cards)
        .set({ isDefault: true, updatedAt: new Date() })
        .where(and(eq(cards.id, cardId), eq(cards.tenantId, tenantId), eq(cards.userId, userId)));
    });
  }

  async deactivateCard(tenantId: string, userId: string, cardId: string): Promise<boolean> {
    const updated = await this.db
      .update(cards)
      .set({ isActive: false, isDefault: false, updatedAt: new Date() })
      .where(
        and(
          eq(cards.id, cardId),
          eq(cards.tenantId, tenantId),
          eq(cards.userId, userId),
          eq(cards.isActive, true),
        ),
      )
      .returning({ id: cards.id });
    return updated.length > 0;
  }

  async insertMandate(mandate: MandateRecord): Promise<void> {
    await this.db.insert(mandates).values(mandate);
  }

  async getMandate(tenantId: string, mandateId: string): Promise<MandateRecord | null> {
    const rows = await this.db
      .select()
      .from(mandates)
      .where(and(eq(mandates.id, mandateId), eq(mandates.tenantId, tenantId)))
      .limit(1);
    return rows[0] ?? null;
  }

  async insertRevealToken(token: RevealTokenRecord): Promise<void> {
    await this.db.insert(revealTokens).values(token);
  }

  async getRevealToken(tokenHash: string): Promise<RevealTokenRecord | null> {
    const rows = await this.db
      .select()
      .from(revealTokens)
      .where(eq(revealTokens.tokenHash, tokenHash))
      .limit(1);
    return rows[0] ?? null;
  }

  async markRevealTokenConsumed(tokenHash: string, consumedAt: Date): Promise<void> {
    await this.db
      .update(revealTokens)
      .set({ consumedAt })
      .where(eq(revealTokens.tokenHash, tokenHash));
  }
}
