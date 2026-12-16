import type { Clock } from '../clock.js';
import { randomUUID } from 'node:crypto';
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

type StoredApiKey = Omit<ApiKeyRecord, 'tenantStatus'>;

/**
 * In-memory store for development, tests, and CI. Single-threaded JS gives us trivially
 * atomic read-modify-write; the Postgres implementation reproduces these semantics with
 * tenant-scoped queries and conditional updates.
 */
export class InMemoryStore implements Store {
  private readonly apiKeys = new Map<string, StoredApiKey>();
  private readonly tenants = new Map<string, { name: string; status: TenantStatus }>();
  private readonly pendingAudits = new Map<string, PendingAdminAudit>();
  private readonly cards = new Map<string, CardRecord>();
  private readonly reservations = new Map<string, CardReservation & CardReservationInfo>();
  private readonly mandates = new Map<string, MandateRecord>();
  private readonly revealTokens = new Map<string, RevealTokenRecord>();

  findApiKeyByHash(keyHash: string): Promise<ApiKeyRecord | null> {
    const key = this.apiKeys.get(keyHash);
    return Promise.resolve(key ? this.withTenantStatus(key) : null);
  }

  findApiKeyById(id: string): Promise<ApiKeyRecord | null> {
    const key = this.storedApiKey(id);
    return Promise.resolve(key ? this.withTenantStatus(key) : null);
  }

  listApiKeys(tenantId: string): Promise<ApiKeyRecord[]> {
    const keys = [...this.apiKeys.values()]
      .filter((key) => key.tenantId === tenantId)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1))
      .map((key) => this.withTenantStatus(key));
    return Promise.resolve(keys);
  }

  insertApiKey(key: NewApiKey): Promise<void> {
    // The database refuses both with a unique index. Replacing the key would also clear its
    // revocation.
    if (this.apiKeys.has(key.keyHash) || this.storedApiKey(key.id)) {
      return Promise.reject(new Error('an API key with this hash or id is already stored'));
    }
    this.apiKeys.set(key.keyHash, {
      id: key.id,
      tenantId: key.tenantId,
      kind: key.kind,
      keyHash: key.keyHash,
      mode: key.mode,
      createdAt: key.createdAt ?? new Date(),
      revokedAt: null,
      expiresAt: key.expiresAt ?? null,
      allowedCidrs: key.allowedCidrs ? [...key.allowedCidrs] : null,
    });
    return this.ensureTenant(key.tenantId, key.tenantId);
  }

  revokeApiKey(id: string, at: Date): Promise<boolean> {
    const key = this.storedApiKey(id);
    if (!key || key.revokedAt) return Promise.resolve(false);
    key.revokedAt = at;
    return Promise.resolve(true);
  }

  setApiKeyExpiry(id: string, at: Date): Promise<boolean> {
    const key = this.storedApiKey(id);
    if (!key || (key.expiresAt && key.expiresAt.getTime() <= at.getTime())) {
      return Promise.resolve(false);
    }
    key.expiresAt = at;
    return Promise.resolve(true);
  }

  ensureTenant(id: string, name: string): Promise<void> {
    if (!this.tenants.has(id)) this.tenants.set(id, { name, status: 'active' });
    return Promise.resolve();
  }

  setTenantStatus(id: string, status: TenantStatus): Promise<boolean> {
    const tenant = this.tenants.get(id);
    if (!tenant) return Promise.resolve(false);
    tenant.status = status;
    return Promise.resolve(true);
  }

  getTenantStatus(id: string): Promise<TenantStatus | null> {
    return Promise.resolve(this.tenants.get(id)?.status ?? null);
  }

  private storedApiKey(id: string): StoredApiKey | undefined {
    return [...this.apiKeys.values()].find((key) => key.id === id);
  }

  applyAdminChange(change: AdminChange, at: Date): Promise<AdminChangeResult> {
    const unchanged = { changed: false, revealTokensEnded: 0 };
    let tenantId: string;
    if (change.event === 'api_key_revoked') {
      const key = this.storedApiKey(change.keyId);
      if (!key || key.revokedAt) return Promise.resolve(unchanged);
      key.revokedAt = at;
      tenantId = key.tenantId;
    } else if (change.event === 'card_reservation_released') {
      tenantId = change.tenantId;
      const slot = this.reservations.get(change.cardId);
      if (
        !slot ||
        slot.tenantId !== tenantId ||
        slot.createdAt >= reservationReleaseCutoff(at) ||
        this.cards.has(change.cardId)
      ) {
        return Promise.resolve(unchanged);
      }
      this.reservations.delete(change.cardId);
    } else {
      const tenant = this.tenants.get(change.tenantId);
      if (!tenant || tenant.status === change.status) return Promise.resolve(unchanged);
      tenant.status = change.status;
      tenantId = change.tenantId;
    }
    const id = randomUUID();
    this.pendingAudits.set(id, { id, ...adminAudit(change, tenantId, at) });
    const revealTokensEnded =
      change.event === 'api_key_revoked' && change.expireTokens
        ? this.endOpenTokens(tenantId, at)
        : 0;
    return Promise.resolve({ changed: true, revealTokensEnded });
  }

  pendingAdminAudits(tenantId: string | undefined, limit = 100): Promise<PendingAdminAudit[]> {
    return Promise.resolve(
      [...this.pendingAudits.values()]
        .filter((row) => tenantId === undefined || row.tenantId === tenantId)
        .slice(0, limit),
    );
  }

  acknowledgeAdminAudit(id: string): Promise<void> {
    this.pendingAudits.delete(id);
    return Promise.resolve();
  }

  private withTenantStatus(key: StoredApiKey): ApiKeyRecord {
    return {
      ...key,
      allowedCidrs: key.allowedCidrs ? [...key.allowedCidrs] : null,
      tenantStatus: this.tenants.get(key.tenantId)?.status ?? null,
    };
  }

  reserveCard({ id, tenantId, userId }: CardReservation, limits: CardLimits): Promise<boolean> {
    if (this.tenants.get(tenantId)?.status !== 'active' || this.reservations.has(id)) {
      return Promise.resolve(false);
    }
    const counts = { userActive: 0, userRows: 0, tenantActive: 0, tenantRows: 0 };
    const count = (owner: string, active: boolean) => {
      counts.tenantRows++;
      if (active) counts.tenantActive++;
      if (owner === userId) {
        counts.userRows++;
        if (active) counts.userActive++;
      }
    };
    for (const card of this.cards.values()) {
      if (card.tenantId === tenantId) count(card.userId, card.isActive);
    }
    for (const slot of this.reservations.values()) {
      if (slot.tenantId === tenantId) count(slot.userId, true);
    }
    if (!hasCardCapacity(limits, counts)) return Promise.resolve(false);
    this.reservations.set(id, { id, tenantId, userId, createdAt: new Date() });
    return Promise.resolve(true);
  }

  listCardReservations(tenantId: string): Promise<CardReservationInfo[]> {
    return Promise.resolve(
      [...this.reservations.values()]
        .filter((slot) => slot.tenantId === tenantId)
        .map(({ id, createdAt }) => ({ id, createdAt: new Date(createdAt) }))
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id)),
    );
  }

  private matchesReservation({ id, tenantId, userId }: CardReservation): boolean {
    const slot = this.reservations.get(id);
    return slot?.tenantId === tenantId && slot.userId === userId;
  }

  hasCardReservation(slot: CardReservation): Promise<boolean> {
    return Promise.resolve(this.matchesReservation(slot));
  }

  releaseCardReservation(slot: CardReservation): Promise<void> {
    if (this.matchesReservation(slot)) this.reservations.delete(slot.id);
    return Promise.resolve();
  }

  insertCard(card: Omit<CardRecord, 'isDefault'>): Promise<void> {
    if (this.tenants.get(card.tenantId)?.status !== 'active' || !this.matchesReservation(card)) {
      return Promise.reject(new Error('Missing card reservation or inactive tenant'));
    }
    const first = ![...this.cards.values()].some(
      (c) => c.tenantId === card.tenantId && c.userId === card.userId && c.isActive,
    );
    this.reservations.delete(card.id);
    this.cards.set(card.id, { ...card, isDefault: card.isActive && first });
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

  setDefaultCard(tenantId: string, userId: string, cardId: string): Promise<boolean> {
    const target = this.cards.get(cardId);
    if (!target?.isActive || target.tenantId !== tenantId || target.userId !== userId) {
      return Promise.resolve(false);
    }
    for (const card of this.cards.values()) {
      if (card.tenantId === tenantId && card.userId === userId && card.isActive) {
        card.isDefault = card.id === cardId;
      }
    }
    return Promise.resolve(true);
  }

  deactivateCard(
    tenantId: string,
    userId: string,
    cardId: string,
    pendingMetadataRef: string | null = null,
  ): Promise<boolean> {
    const card = this.cards.get(cardId);
    if (!card || card.tenantId !== tenantId || card.userId !== userId || !card.isActive) {
      return Promise.resolve(false);
    }
    Object.assign(card, {
      isActive: false,
      isDefault: false,
      vaultRef: '',
      last4: '',
      expMonth: 0,
      expYear: 0,
      metadataRef: pendingMetadataRef,
      updatedAt: new Date(),
    } satisfies Partial<CardRecord>);
    return Promise.resolve(true);
  }

  pendingMetadataDeletes(afterId: string | null, limit: number): Promise<PendingMetadataDelete[]> {
    const pending = [...this.cards.values()]
      .filter((card) => !card.isActive && (afterId === null || card.id > afterId))
      .flatMap(({ id, tenantId, metadataRef }) =>
        metadataRef === null ? [] : [{ id, tenantId, metadataRef }],
      )
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .slice(0, limit);
    return Promise.resolve(pending);
  }

  completeMetadataDelete({ id, tenantId, metadataRef }: PendingMetadataDelete): Promise<void> {
    const card = this.cards.get(id);
    if (card && !card.isActive && card.tenantId === tenantId && card.metadataRef === metadataRef) {
      card.metadataRef = null;
    }
    return Promise.resolve();
  }

  listCardVaultRefs(afterId: string | null, limit: number): Promise<CardVaultRef[]> {
    const refs = [...this.cards.values()]
      .filter((card) => card.vaultRef !== '' && (afterId === null || card.id > afterId))
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .slice(0, limit)
      .map(({ id, tenantId, vaultRef, metadataRef }) => ({ id, tenantId, vaultRef, metadataRef }));
    return Promise.resolve(refs);
  }

  replaceCardVaultRef(
    tenantId: string,
    cardId: string,
    from: string,
    to: string,
    field: CardRefField = 'vaultRef',
  ): Promise<boolean> {
    const card = this.cards.get(cardId);
    if (!card || card.tenantId !== tenantId || card[field] !== from) {
      return Promise.resolve(false);
    }
    card[field] = to;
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

  private checkRevealKey(token: RevealTokenRecord, now: Date) {
    const key = this.storedApiKey(token.keyId);
    return revealKeyRefusal(key && this.withTenantStatus(key), token.tenantId, now);
  }

  insertRevealToken(token: RevealTokenRecord, clock: Clock): Promise<RevealTokenInsertResult> {
    const refusal = this.checkRevealKey(token, clock());
    if (refusal) return Promise.resolve(refusal);
    if (!this.mandates.has(token.mandateId)) return Promise.resolve('mandate_not_found');
    this.revealTokens.set(token.tokenHash, { ...token });
    return Promise.resolve('inserted');
  }

  getRevealToken(tokenHash: string): Promise<RevealTokenRecord | null> {
    const token = this.revealTokens.get(tokenHash);
    return Promise.resolve(token ? { ...token } : null);
  }

  consumeRevealToken(
    presented: RevealTokenRecord,
    userId: string,
    clock: Clock,
  ): Promise<RevealTokenRecord | null> {
    const token = this.revealTokens.get(presented.tokenHash);
    const now = clock();
    if (
      !token ||
      token.keyId !== presented.keyId ||
      token.tenantId !== presented.tenantId ||
      this.checkRevealKey(token, now) ||
      token.userId !== userId ||
      token.consumedAt ||
      token.expiresAt.getTime() <= now.getTime()
    ) {
      return Promise.resolve(null);
    }
    token.consumedAt = now;
    return Promise.resolve({ ...token });
  }

  expireRevealTokens(tenantId: string, at: Date): Promise<number> {
    return Promise.resolve(this.endOpenTokens(tenantId, at));
  }

  private endOpenTokens(tenantId: string, at: Date): number {
    const open = [...this.revealTokens.values()].filter(
      (t) => t.tenantId === tenantId && !t.consumedAt && t.expiresAt.getTime() > at.getTime(),
    );
    for (const token of open) token.expiresAt = at;
    return open.length;
  }

  purgeRevealTokens(cutoff: Date, limit: number): Promise<number> {
    const doomed = oldestFirst(
      [...this.revealTokens.values()].filter((t) => t.expiresAt.getTime() < cutoff.getTime()),
      (t) => t.expiresAt,
      limit,
    );
    for (const token of doomed) this.revealTokens.delete(token.tokenHash);
    return Promise.resolve(doomed.length);
  }

  purgeMandates(cutoff: Date, limit: number): Promise<number> {
    const named = new Set([...this.revealTokens.values()].map((t) => t.mandateId));
    const doomed = oldestFirst(
      [...this.mandates.values()].filter(
        (m) => m.createdAt.getTime() < cutoff.getTime() && !named.has(m.id),
      ),
      (m) => m.createdAt,
      limit,
    );
    for (const mandate of doomed) this.mandates.delete(mandate.id);
    return Promise.resolve(doomed.length);
  }

  purgeInactiveCards(cutoff: Date, limit: number): Promise<number> {
    const named = new Set<string | null | undefined>([
      ...[...this.mandates.values()].map((m) => m.cardId),
      ...[...this.revealTokens.values()].map((t) => t.cardId),
    ]);
    const doomed = oldestFirst(
      [...this.cards.values()].filter(
        (c) =>
          !c.isActive &&
          c.metadataRef === null &&
          c.updatedAt.getTime() < cutoff.getTime() &&
          !named.has(c.id),
      ),
      (c) => c.updatedAt,
      limit,
    );
    for (const card of doomed) this.cards.delete(card.id);
    return Promise.resolve(doomed.length);
  }

  ping(): Promise<boolean> {
    return Promise.resolve(true);
  }
}

function oldestFirst<T>(rows: T[], age: (row: T) => Date, limit: number): T[] {
  return rows.sort((a, b) => age(a).getTime() - age(b).getTime()).slice(0, limit);
}
