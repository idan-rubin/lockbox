import { and, asc, desc, eq, gt, inArray, isNull, lt, ne, notExists, or, sql } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import {
  apiKeys,
  cards,
  mandates,
  pendingAdminAudits,
  revealTokens,
  tenants,
} from '../db/schema.js';
import { databaseErrorCode } from '../errors.js';
import { adminAudit, type AdminChange, type PendingAdminAudit } from './types.js';
import type {
  AdminChangeResult,
  ApiKeyKind,
  ApiKeyRecord,
  CardRecord,
  CardVaultRef,
  MandateRecord,
  NewApiKey,
  RevealTokenRecord,
  Store,
  TenantStatus,
} from './types.js';

// The column is free text. Whatever is not 'active' must never read as active.
function tenantStatus(status: string): TenantStatus {
  return status === 'active' ? 'active' : 'suspended';
}

function withTenantStatus(key: typeof apiKeys.$inferSelect, status: string | null): ApiKeyRecord {
  return {
    id: key.id,
    tenantId: key.tenantId,
    kind: key.kind as ApiKeyKind,
    keyHash: key.keyHash,
    mode: key.mode,
    createdAt: key.createdAt,
    revokedAt: key.revokedAt,
    expiresAt: key.expiresAt,
    allowedCidrs:
      key.allowedCidrs === null
        ? null
        : key.allowedCidrs
            .split(',')
            .map((range) => range.trim())
            .filter((range) => range !== ''),
    tenantStatus: status === null ? null : tenantStatus(status),
  };
}

/** Postgres (Drizzle) implementation of the store. Every query is tenant-scoped. */
export class PostgresStore implements Store {
  constructor(private readonly db: Database) {}

  private apiKeysWithTenant() {
    return this.db
      .select({ key: apiKeys, status: tenants.status })
      .from(apiKeys)
      .leftJoin(tenants, eq(tenants.id, apiKeys.tenantId));
  }

  async findApiKeyByHash(keyHash: string): Promise<ApiKeyRecord | null> {
    const rows = await this.apiKeysWithTenant().where(eq(apiKeys.keyHash, keyHash)).limit(1);
    const row = rows[0];
    return row ? withTenantStatus(row.key, row.status) : null;
  }

  async findApiKeyById(id: string): Promise<ApiKeyRecord | null> {
    const rows = await this.apiKeysWithTenant().where(eq(apiKeys.id, id)).limit(1);
    const row = rows[0];
    return row ? withTenantStatus(row.key, row.status) : null;
  }

  async listApiKeys(tenantId: string): Promise<ApiKeyRecord[]> {
    const rows = await this.apiKeysWithTenant()
      .where(eq(apiKeys.tenantId, tenantId))
      .orderBy(asc(apiKeys.createdAt), asc(apiKeys.id));
    return rows.map((row) => withTenantStatus(row.key, row.status));
  }

  async insertApiKey(key: NewApiKey): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx
        .insert(tenants)
        .values({ id: key.tenantId, name: key.tenantId })
        .onConflictDoNothing({ target: tenants.id });
      await tx.insert(apiKeys).values({
        id: key.id,
        tenantId: key.tenantId,
        kind: key.kind,
        keyHash: key.keyHash,
        mode: key.mode,
        createdAt: key.createdAt,
        expiresAt: key.expiresAt ?? null,
        allowedCidrs: key.allowedCidrs ? key.allowedCidrs.join(',') : null,
      });
    });
  }

  async revokeApiKey(id: string, at: Date): Promise<boolean> {
    const updated = await this.db
      .update(apiKeys)
      .set({ revokedAt: at })
      .where(and(eq(apiKeys.id, id), isNull(apiKeys.revokedAt)))
      .returning({ id: apiKeys.id });
    return updated.length > 0;
  }

  async setApiKeyExpiry(id: string, at: Date): Promise<boolean> {
    const updated = await this.db
      .update(apiKeys)
      .set({ expiresAt: at })
      .where(and(eq(apiKeys.id, id), or(isNull(apiKeys.expiresAt), gt(apiKeys.expiresAt, at))))
      .returning({ id: apiKeys.id });
    return updated.length > 0;
  }

  async ensureTenant(id: string, name: string): Promise<void> {
    await this.db.insert(tenants).values({ id, name }).onConflictDoNothing({ target: tenants.id });
  }

  async setTenantStatus(id: string, status: TenantStatus): Promise<boolean> {
    const updated = await this.db
      .update(tenants)
      .set({ status })
      .where(eq(tenants.id, id))
      .returning({ id: tenants.id });
    return updated.length > 0;
  }

  async getTenantStatus(id: string): Promise<TenantStatus | null> {
    const rows = await this.db
      .select({ status: tenants.status })
      .from(tenants)
      .where(eq(tenants.id, id))
      .limit(1);
    const row = rows[0];
    return row ? tenantStatus(row.status) : null;
  }

  async applyAdminChange(change: AdminChange, at: Date): Promise<AdminChangeResult> {
    return this.db.transaction(async (tx) => {
      // Only the transaction that changes the row creates an event, even with concurrent retries.
      const [updated] =
        change.event === 'api_key_revoked'
          ? await tx
              .update(apiKeys)
              .set({ revokedAt: at })
              .where(and(eq(apiKeys.id, change.keyId), isNull(apiKeys.revokedAt)))
              .returning({ tenantId: apiKeys.tenantId })
          : await tx
              .update(tenants)
              .set({ status: change.status })
              .where(and(eq(tenants.id, change.tenantId), ne(tenants.status, change.status)))
              .returning({ tenantId: tenants.id });
      if (!updated) return { changed: false, revealTokensEnded: 0 };
      await tx.insert(pendingAdminAudits).values(adminAudit(change, updated.tenantId, at));
      const revealTokensEnded =
        change.event === 'api_key_revoked' && change.expireTokens
          ? await this.endOpenTokens(tx, updated.tenantId, at)
          : 0;
      return { changed: true, revealTokensEnded };
    });
  }

  async pendingAdminAudits(
    tenantId: string | undefined,
    limit = 100,
  ): Promise<PendingAdminAudit[]> {
    return this.db
      .select()
      .from(pendingAdminAudits)
      .where(tenantId === undefined ? undefined : eq(pendingAdminAudits.tenantId, tenantId))
      .orderBy(asc(pendingAdminAudits.createdAt), asc(pendingAdminAudits.id))
      .limit(limit);
  }

  async acknowledgeAdminAudit(id: string): Promise<void> {
    await this.db.delete(pendingAdminAudits).where(eq(pendingAdminAudits.id, id));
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
      .set({
        isActive: false,
        isDefault: false,
        vaultRef: '',
        last4: '',
        expMonth: 0,
        expYear: 0,
        cardholderName: null,
        email: null,
        billingLine1: null,
        billingCity: null,
        billingState: null,
        billingZip: null,
        billingCountry: null,
        updatedAt: new Date(),
      })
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

  async listCardVaultRefs(afterId: string | null, limit: number): Promise<CardVaultRef[]> {
    return this.db
      .select({ id: cards.id, tenantId: cards.tenantId, vaultRef: cards.vaultRef })
      .from(cards)
      .where(and(ne(cards.vaultRef, ''), afterId === null ? undefined : gt(cards.id, afterId)))
      .orderBy(asc(cards.id))
      .limit(limit);
  }

  async replaceCardVaultRef(
    tenantId: string,
    cardId: string,
    from: string,
    to: string,
  ): Promise<boolean> {
    const updated = await this.db
      .update(cards)
      .set({ vaultRef: to })
      .where(and(eq(cards.id, cardId), eq(cards.tenantId, tenantId), eq(cards.vaultRef, from)))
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

  async consumeMandate(
    tenantId: string,
    mandateId: string,
    now: Date,
  ): Promise<MandateRecord | null> {
    const rows = await this.db
      .update(mandates)
      .set({ consumedAt: now })
      .where(
        and(
          eq(mandates.id, mandateId),
          eq(mandates.tenantId, tenantId),
          isNull(mandates.consumedAt),
        ),
      )
      .returning();
    return rows[0] ?? null;
  }

  async insertRevealToken(token: RevealTokenRecord): Promise<boolean> {
    try {
      await this.db.insert(revealTokens).values(token);
      return true;
    } catch (error) {
      // The only foreign key on reveal_tokens is the mandate. A concurrent purge may
      // have removed it after the service read it but before this insert took its lock.
      if (databaseErrorCode(error) === '23503') return false;
      throw error;
    }
  }

  async getRevealToken(tokenHash: string): Promise<RevealTokenRecord | null> {
    const rows = await this.db
      .select()
      .from(revealTokens)
      .where(eq(revealTokens.tokenHash, tokenHash))
      .limit(1);
    return rows[0] ?? null;
  }

  async consumeRevealToken(
    tokenHash: string,
    userId: string,
    now: Date,
  ): Promise<RevealTokenRecord | null> {
    const rows = await this.db
      .update(revealTokens)
      .set({ consumedAt: now })
      .where(
        and(
          eq(revealTokens.tokenHash, tokenHash),
          eq(revealTokens.userId, userId),
          isNull(revealTokens.consumedAt),
          gt(revealTokens.expiresAt, now),
        ),
      )
      .returning();
    return rows[0] ?? null;
  }

  expireRevealTokens(tenantId: string, at: Date): Promise<number> {
    return this.endOpenTokens(this.db, tenantId, at);
  }

  private async endOpenTokens(
    db: Pick<Database, 'update'>,
    tenantId: string,
    at: Date,
  ): Promise<number> {
    const ended = await db
      .update(revealTokens)
      .set({ expiresAt: at })
      .where(
        and(
          eq(revealTokens.tenantId, tenantId),
          isNull(revealTokens.consumedAt),
          gt(revealTokens.expiresAt, at),
        ),
      )
      .returning({ tokenHash: revealTokens.tokenHash });
    return ended.length;
  }

  async purgeRevealTokens(cutoff: Date, limit: number): Promise<number> {
    const doomed = this.db
      .select({ tokenHash: revealTokens.tokenHash })
      .from(revealTokens)
      .where(lt(revealTokens.expiresAt, cutoff))
      .orderBy(asc(revealTokens.expiresAt))
      .limit(limit);
    const deleted = await this.db
      .delete(revealTokens)
      .where(inArray(revealTokens.tokenHash, doomed))
      .returning({ tokenHash: revealTokens.tokenHash });
    return deleted.length;
  }

  async purgeMandates(cutoff: Date, limit: number): Promise<number> {
    return this.db.transaction(
      async (tx) => {
        const tokenOfMandate = tx
          .select({ one: sql`1` })
          .from(revealTokens)
          .where(eq(revealTokens.mandateId, mandates.id));
        const candidates = await tx
          .select({ id: mandates.id })
          .from(mandates)
          .where(and(lt(mandates.createdAt, cutoff), notExists(tokenOfMandate)))
          .orderBy(asc(mandates.createdAt))
          .limit(limit)
          .for('update', { skipLocked: true });
        if (candidates.length === 0) return 0;

        // An insert may have committed between the first statement's snapshot and its row
        // lock. Check again with a fresh snapshot while the locks prevent new references.
        const deleted = await tx
          .delete(mandates)
          .where(
            and(
              inArray(
                mandates.id,
                candidates.map((m) => m.id),
              ),
              notExists(tokenOfMandate),
            ),
          )
          .returning({ id: mandates.id });
        return deleted.length;
      },
      { isolationLevel: 'read committed' },
    );
  }

  async purgeInactiveCards(cutoff: Date, limit: number): Promise<number> {
    const mandateOfCard = this.db
      .select({ one: sql`1` })
      .from(mandates)
      .where(eq(mandates.cardId, cards.id));
    const tokenOfCard = this.db
      .select({ one: sql`1` })
      .from(revealTokens)
      .where(eq(revealTokens.cardId, cards.id));
    const doomed = this.db
      .select({ id: cards.id })
      .from(cards)
      .where(
        and(
          eq(cards.isActive, false),
          lt(cards.updatedAt, cutoff),
          notExists(mandateOfCard),
          notExists(tokenOfCard),
        ),
      )
      .orderBy(asc(cards.updatedAt))
      .limit(limit);
    // The delete repeats the inactive check, so a row can never go while it is active.
    const deleted = await this.db
      .delete(cards)
      .where(and(inArray(cards.id, doomed), eq(cards.isActive, false)))
      .returning({ id: cards.id });
    return deleted.length;
  }

  async ping(): Promise<boolean> {
    try {
      await this.db.execute(sql`select 1`);
      return true;
    } catch {
      return false;
    }
  }
}
