import type { Clock } from '../clock.js';
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  isNotNull,
  lt,
  ne,
  notExists,
  or,
  sql,
} from 'drizzle-orm';
import type { Database } from '../db/client.js';
import {
  apiKeys,
  cardReservations,
  cards,
  mandates,
  pendingAdminAudits,
  revealTokens,
  tenants,
} from '../db/schema.js';
import { databaseErrorCode } from '../errors.js';
import {
  adminAudit,
  type AdminChange,
  hasCardCapacity,
  type PendingAdminAudit,
  reservationReleaseCutoff,
  revealKeyRefusal,
} from './types.js';
import type {
  AdminChangeResult,
  ApiKeyKind,
  ApiKeyRecord,
  CardLimits,
  CardRecord,
  CardRefField,
  CardReservation,
  CardReservationInfo,
  CardVaultRef,
  PendingMetadataDelete,
  MandateRecord,
  NewApiKey,
  RevealTokenInsertResult,
  RevealTokenRecord,
  Store,
  TenantStatus,
} from './types.js';

const cardColumns = {
  id: cards.id,
  tenantId: cards.tenantId,
  userId: cards.userId,
  vaultRef: cards.vaultRef,
  metadataRef: cards.metadataRef,
  last4: cards.last4,
  brand: cards.brand,
  expMonth: cards.expMonth,
  expYear: cards.expYear,
  isDefault: cards.isDefault,
  isActive: cards.isActive,
  createdAt: cards.createdAt,
  updatedAt: cards.updatedAt,
} satisfies Record<keyof CardRecord, unknown>;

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
    return this.db.transaction(
      async (tx) => {
        // Only the transaction that changes the row creates an event, even with concurrent retries.
        let updated: { tenantId: string } | undefined;
        if (change.event === 'api_key_revoked') {
          [updated] = await tx
            .update(apiKeys)
            .set({ revokedAt: at })
            .where(and(eq(apiKeys.id, change.keyId), isNull(apiKeys.revokedAt)))
            .returning({ tenantId: apiKeys.tenantId });
        } else if (change.event === 'card_reservation_released') {
          const saved = tx.select({ id: cards.id }).from(cards).where(eq(cards.id, change.cardId));
          [updated] = await tx
            .delete(cardReservations)
            .where(
              and(
                eq(cardReservations.tenantId, change.tenantId),
                eq(cardReservations.id, change.cardId),
                lt(cardReservations.createdAt, reservationReleaseCutoff(at)),
                notExists(saved),
              ),
            )
            .returning({ tenantId: cardReservations.tenantId });
        } else {
          [updated] = await tx
            .update(tenants)
            .set({ status: change.status })
            .where(and(eq(tenants.id, change.tenantId), ne(tenants.status, change.status)))
            .returning({ tenantId: tenants.id });
        }
        if (!updated) return { changed: false, revealTokensEnded: 0 };
        await tx.insert(pendingAdminAudits).values(adminAudit(change, updated.tenantId, at));
        const revealTokensEnded =
          change.event === 'api_key_revoked' && change.expireTokens
            ? await this.endOpenTokens(tx, updated.tenantId, at)
            : 0;
        return { changed: true, revealTokensEnded };
      },
      { isolationLevel: 'read committed' },
    );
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

  // The tenant row exists even before the first card. Take its lock before counting so
  // the next READ COMMITTED statement sees the previous writer's reservation or card.
  private async lockCardTenant(tx: Pick<Database, 'select'>, tenantId: string) {
    const [tenant] = await tx
      .select({ status: tenants.status })
      .from(tenants)
      .where(eq(tenants.id, tenantId))
      .for('update');
    return tenant?.status === 'active';
  }

  async reserveCard(
    { id, tenantId, userId }: CardReservation,
    limits: CardLimits,
  ): Promise<boolean> {
    return this.db.transaction(
      async (tx) => {
        if (!(await this.lockCardTenant(tx, tenantId))) return false;
        const [saved] = await tx
          .select({
            rows: count(),
            active: count(sql`case when ${cards.isActive} then 1 end`),
            userRows: count(sql`case when ${cards.userId} = ${userId} then 1 end`),
            userActive: count(
              sql`case when ${cards.isActive} and ${cards.userId} = ${userId} then 1 end`,
            ),
          })
          .from(cards)
          .where(eq(cards.tenantId, tenantId));
        const [held] = await tx
          .select({
            rows: count(),
            user: count(sql`case when ${cardReservations.userId} = ${userId} then 1 end`),
          })
          .from(cardReservations)
          .where(eq(cardReservations.tenantId, tenantId));
        if (!saved || !held) throw new Error('Card count unavailable');
        if (
          !hasCardCapacity(limits, {
            userActive: saved.userActive + held.user,
            userRows: saved.userRows + held.user,
            tenantActive: saved.active + held.rows,
            tenantRows: saved.rows + held.rows,
          })
        ) {
          return false;
        }
        await tx.insert(cardReservations).values({ id, tenantId, userId });
        return true;
      },
      { isolationLevel: 'read committed' },
    );
  }

  async listCardReservations(tenantId: string): Promise<CardReservationInfo[]> {
    return this.db
      .select({ id: cardReservations.id, createdAt: cardReservations.createdAt })
      .from(cardReservations)
      .where(eq(cardReservations.tenantId, tenantId))
      .orderBy(asc(cardReservations.createdAt), asc(cardReservations.id));
  }

  private matchesReservation({ id, tenantId, userId }: CardReservation) {
    return and(
      eq(cardReservations.id, id),
      eq(cardReservations.tenantId, tenantId),
      eq(cardReservations.userId, userId),
    );
  }

  async hasCardReservation(slot: CardReservation): Promise<boolean> {
    // A plain read can see a reservation while its replacement card is committing.
    const rows = await this.db
      .select({ id: cardReservations.id })
      .from(cardReservations)
      .where(this.matchesReservation(slot))
      .for('update');
    return rows.length > 0;
  }

  async releaseCardReservation(slot: CardReservation): Promise<void> {
    // If the connection dropped during COMMIT, wait for the reservation transaction to finish.
    await this.db.transaction(
      async (tx) => {
        await this.lockCardTenant(tx, slot.tenantId);
        await tx.delete(cardReservations).where(this.matchesReservation(slot));
      },
      { isolationLevel: 'read committed' },
    );
  }

  async insertCard(card: Omit<CardRecord, 'isDefault'>): Promise<void> {
    const { tenantId, userId } = card;
    await this.db.transaction(
      async (tx) => {
        if (!(await this.lockCardTenant(tx, tenantId))) throw new Error('Inactive tenant');
        const [slot] = await tx
          .delete(cardReservations)
          .where(this.matchesReservation(card))
          .returning({ id: cardReservations.id });
        if (!slot) throw new Error('Missing card reservation');
        const existing = tx
          .select({ id: cards.id })
          .from(cards)
          .where(
            and(eq(cards.tenantId, tenantId), eq(cards.userId, userId), eq(cards.isActive, true)),
          );
        await tx.insert(cards).values({ ...card, isDefault: card.isActive && notExists(existing) });
      },
      { isolationLevel: 'read committed' },
    );
  }

  async getCard(tenantId: string, userId: string, cardId: string): Promise<CardRecord | null> {
    const rows = await this.db
      .select(cardColumns)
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
      .select(cardColumns)
      .from(cards)
      .where(and(eq(cards.id, cardId), eq(cards.tenantId, tenantId), eq(cards.isActive, true)))
      .limit(1);
    return rows[0] ?? null;
  }

  async listActiveCards(tenantId: string, userId: string): Promise<CardRecord[]> {
    return this.db
      .select(cardColumns)
      .from(cards)
      .where(and(eq(cards.tenantId, tenantId), eq(cards.userId, userId), eq(cards.isActive, true)))
      .orderBy(asc(cards.createdAt));
  }

  async getDefaultCard(tenantId: string, userId: string): Promise<CardRecord | null> {
    const rows = await this.db
      .select(cardColumns)
      .from(cards)
      .where(and(eq(cards.tenantId, tenantId), eq(cards.userId, userId), eq(cards.isActive, true)))
      .orderBy(desc(cards.isDefault), asc(cards.createdAt))
      .limit(1);
    return rows[0] ?? null;
  }

  async setDefaultCard(tenantId: string, userId: string, cardId: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      if (!(await this.lockCardTenant(tx, tenantId))) return false;
      const owner = and(eq(cards.tenantId, tenantId), eq(cards.userId, userId));
      const target = and(owner, eq(cards.id, cardId), eq(cards.isActive, true));
      const [card] = await tx.select({ id: cards.id }).from(cards).where(target).for('update');
      if (!card) return false;
      await tx
        .update(cards)
        .set({ isDefault: false })
        .where(and(owner, eq(cards.isDefault, true)));
      await tx.update(cards).set({ isDefault: true, updatedAt: new Date() }).where(target);
      return true;
    });
  }

  async deactivateCard(
    tenantId: string,
    userId: string,
    cardId: string,
    pendingMetadataRef: string | null = null,
  ): Promise<boolean> {
    const updated = await this.db
      .update(cards)
      .set({
        isActive: false,
        isDefault: false,
        vaultRef: '',
        last4: '',
        expMonth: 0,
        expYear: 0,
        metadataRef: pendingMetadataRef,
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

  async pendingMetadataDeletes(
    afterId: string | null,
    limit: number,
  ): Promise<PendingMetadataDelete[]> {
    return this.db
      .select({
        id: cards.id,
        tenantId: cards.tenantId,
        metadataRef: sql<string>`${cards.metadataRef}`,
      })
      .from(cards)
      .where(
        and(
          eq(cards.isActive, false),
          isNotNull(cards.metadataRef),
          afterId === null ? undefined : gt(cards.id, afterId),
        ),
      )
      .orderBy(asc(cards.id))
      .limit(limit);
  }

  async completeMetadataDelete({
    id,
    tenantId,
    metadataRef,
  }: PendingMetadataDelete): Promise<void> {
    await this.db
      .update(cards)
      .set({ metadataRef: null })
      .where(
        and(
          eq(cards.id, id),
          eq(cards.tenantId, tenantId),
          eq(cards.isActive, false),
          eq(cards.metadataRef, metadataRef),
        ),
      );
  }

  async listCardVaultRefs(afterId: string | null, limit: number): Promise<CardVaultRef[]> {
    return this.db
      .select({
        id: cards.id,
        tenantId: cards.tenantId,
        vaultRef: cards.vaultRef,
        metadataRef: cards.metadataRef,
      })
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
    field: CardRefField = 'vaultRef',
  ): Promise<boolean> {
    const updated = await this.db
      .update(cards)
      .set({ [field]: to })
      .where(and(eq(cards.id, cardId), eq(cards.tenantId, tenantId), eq(cards[field], from)))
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

  // Take the key lock before touching the token, in the same order as revoke-key. FOR SHARE
  // lets other mints proceed but conflicts with the update to revoked_at. If we win, the
  // sweep sees the committed insert in its next READ COMMITTED statement. Otherwise the
  // locking read sees the revocation. Hold the tenant status stable until the write, too.
  private async lockRevealKey(tx: Pick<Database, 'select'>, token: RevealTokenRecord) {
    const [row] = await tx
      .select({ key: apiKeys, status: tenants.status })
      .from(apiKeys)
      .innerJoin(tenants, eq(tenants.id, apiKeys.tenantId))
      .where(and(eq(apiKeys.id, token.keyId), eq(apiKeys.tenantId, token.tenantId)))
      .for('share');
    return row && withTenantStatus(row.key, row.status);
  }

  async insertRevealToken(
    token: RevealTokenRecord,
    clock: Clock,
  ): Promise<RevealTokenInsertResult> {
    try {
      return await this.db.transaction(async (tx) => {
        const key = await this.lockRevealKey(tx, token);
        const refusal = revealKeyRefusal(key, token.tenantId, clock());
        if (refusal) return refusal;
        await tx.insert(revealTokens).values(token);
        return 'inserted' as const;
      });
    } catch (error) {
      // The key is locked, but retention can still have removed the mandate.
      if (databaseErrorCode(error) === '23503') return 'mandate_not_found';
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
    token: RevealTokenRecord,
    userId: string,
    clock: Clock,
  ): Promise<RevealTokenRecord | null> {
    return this.db.transaction(async (tx) => {
      const key = await this.lockRevealKey(tx, token);
      const now = clock();
      if (revealKeyRefusal(key, token.tenantId, now)) return null;
      const [row] = await tx
        .update(revealTokens)
        .set({ consumedAt: now })
        .where(
          and(
            eq(revealTokens.tokenHash, token.tokenHash),
            eq(revealTokens.keyId, token.keyId),
            eq(revealTokens.tenantId, token.tenantId),
            eq(revealTokens.userId, userId),
            isNull(revealTokens.consumedAt),
            gt(revealTokens.expiresAt, now),
          ),
        )
        .returning();
      return row ?? null;
    });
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
          isNull(cards.metadataRef),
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
