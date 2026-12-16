import type { Clock } from '../clock.js';
export type ApiKeyKind = 'secret' | 'public';

export type TenantStatus = 'active' | 'suspended';

export type AdminChange =
  | { event: 'card_reservation_released'; tenantId: string; cardId: string }
  | { event: 'api_key_revoked'; keyId: string; expireTokens: boolean }
  | { event: 'tenant_status_changed'; tenantId: string; status: TenantStatus };

export interface AdminChangeResult {
  changed: boolean;
  revealTokensEnded: number;
}

export interface PendingAdminAudit {
  id: string;
  tenantId: string;
  event: AdminChange['event'];
  reason: string;
  createdAt: Date;
}

function adminReason(change: AdminChange): string {
  switch (change.event) {
    case 'api_key_revoked':
      return `key=${change.keyId}`;
    case 'tenant_status_changed':
      return `status=${change.status}`;
    case 'card_reservation_released':
      return `card=${change.cardId}`;
  }
}

export function adminAudit(change: AdminChange, tenantId: string, createdAt: Date) {
  return { tenantId, event: change.event, reason: adminReason(change), createdAt };
}

export interface ApiKeyRecord {
  id: string;
  tenantId: string;
  kind: ApiKeyKind;
  keyHash: string;
  mode: string;
  createdAt: Date;
  revokedAt: Date | null;
  expiresAt: Date | null;
  /** Address ranges the key may be used from. Null allows any address. */
  allowedCidrs: string[] | null;
  /** The status of the key's tenant. Null when the tenant has no row. */
  tenantStatus: TenantStatus | null;
}

/** A key as it is inserted. The store gives it a creation time when none is set. */
export interface NewApiKey {
  id: string;
  tenantId: string;
  kind: ApiKeyKind;
  keyHash: string;
  mode: string;
  createdAt?: Date;
  expiresAt?: Date | null;
  allowedCidrs?: string[] | null;
}

export interface CardRecord {
  id: string;
  tenantId: string;
  userId: string;
  vaultRef: string;
  last4: string;
  brand: string;
  expMonth: number;
  expYear: number;
  metadataRef: string | null;
  isDefault: boolean;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export type PendingMetadataDelete = Pick<CardRecord, 'tenantId' | 'id'> & { metadataRef: string };

export type CardReservation = Pick<CardRecord, 'id' | 'tenantId' | 'userId'>;

export type CardReservationInfo = Pick<CardRecord, 'id' | 'createdAt'>;

export const RESERVATION_MIN_AGE_MINUTES = 15;

export function reservationReleaseCutoff(now: Date): Date {
  return new Date(now.getTime() - RESERVATION_MIN_AGE_MINUTES * 60_000);
}

export interface CardLimits {
  perUser: number;
  perTenant: number;
  rowsPerUser: number;
  rowsPerTenant: number;
}

interface CardCounts {
  userActive: number;
  userRows: number;
  tenantActive: number;
  tenantRows: number;
}

/** Each reservation counts as one active card and one stored row. */
export function hasCardCapacity(limits: CardLimits, counts: CardCounts) {
  return (
    counts.userActive < limits.perUser &&
    counts.userRows < limits.rowsPerUser &&
    counts.tenantActive < limits.perTenant &&
    counts.tenantRows < limits.rowsPerTenant
  );
}

export type CardVaultRef = Pick<CardRecord, 'id' | 'tenantId' | 'vaultRef' | 'metadataRef'>;
export type CardRefField = 'vaultRef' | 'metadataRef';

export interface MandateRecord {
  id: string;
  tenantId: string;
  userId: string;
  /** Optional: the specific card this mandate authorizes; reveal is bound to it when set. */
  cardId?: string | null;
  product: string;
  price: string;
  currency: string;
  merchant: string;
  merchantLink: string;
  productDescription: string;
  mode: string;
  requestId: string;
  createdAt: Date;
  consumedAt?: Date | null;
}

export interface RevealTokenRecord {
  tokenHash: string;
  keyId: string;
  tenantId: string;
  userId: string;
  mandateId: string;
  cardId: string;
  expiresAt: Date;
  consumedAt: Date | null;
  createdAt: Date;
}

/** Recheck the key under the same lock as the token write. */
export function revealKeyRefusal(
  key:
    | Pick<ApiKeyRecord, 'kind' | 'tenantId' | 'revokedAt' | 'expiresAt' | 'tenantStatus'>
    | undefined,
  tenantId: string,
  now: Date,
) {
  if (!key || key.tenantId !== tenantId || key.kind !== 'secret') return 'invalid_api_key';
  if (key.revokedAt !== null) return 'revoked_api_key';
  if (key.expiresAt !== null && key.expiresAt <= now) return 'expired_api_key';
  if (key.tenantStatus !== 'active') return 'tenant_not_active';
  return null;
}

export type RevealTokenInsertResult =
  'inserted' | 'mandate_not_found' | NonNullable<ReturnType<typeof revealKeyRefusal>>;

/**
 * Persistence boundary. Implemented in-memory (dev/test) and over Postgres (prod).
 * Every read/write is scoped by `tenantId` — never trust `userId` alone for isolation.
 */
export interface Store {
  /** The key with this hash, also when it is revoked or expired. The caller decides on those. */
  findApiKeyByHash(keyHash: string): Promise<ApiKeyRecord | null>;
  findApiKeyById(id: string): Promise<ApiKeyRecord | null>;
  /** Every key of the tenant, the oldest first. */
  listApiKeys(tenantId: string): Promise<ApiKeyRecord[]>;
  /** Inserts the key and gives its tenant a row, named by its id, when it has none. */
  insertApiKey(key: NewApiKey): Promise<void>;
  /** True when it changed a row. A key that is already revoked keeps its first date. */
  revokeApiKey(id: string, at: Date): Promise<boolean>;
  /** True when it changed a row. An expiry that is already set is never moved later. */
  setApiKeyExpiry(id: string, at: Date): Promise<boolean>;

  /** Creates the tenant's row when it is missing. An existing row is never changed. */
  ensureTenant(id: string, name: string): Promise<void>;
  /** True when the tenant has a row. */
  setTenantStatus(id: string, status: TenantStatus): Promise<boolean>;
  /** Null when the tenant has no row. */
  getTenantStatus(id: string): Promise<TenantStatus | null>;

  /** Commit the change, any requested token expiry and its pending audit together. */
  applyAdminChange(change: AdminChange, at: Date): Promise<AdminChangeResult>;
  /** Only scheduled maintenance requests pending events across all tenants. */
  pendingAdminAudits(tenantId: string | undefined, limit?: number): Promise<PendingAdminAudit[]>;
  acknowledgeAdminAudit(id: string): Promise<void>;

  reserveCard(slot: CardReservation, limits: CardLimits): Promise<boolean>;
  insertCard(card: Omit<CardRecord, 'isDefault'>): Promise<void>;
  listCardReservations(tenantId: string): Promise<CardReservationInfo[]>;
  hasCardReservation(slot: CardReservation): Promise<boolean>;
  releaseCardReservation(slot: CardReservation): Promise<void>;
  getCard(tenantId: string, userId: string, cardId: string): Promise<CardRecord | null>;
  getCardByIdForTenant(tenantId: string, cardId: string): Promise<CardRecord | null>;
  listActiveCards(tenantId: string, userId: string): Promise<CardRecord[]>;
  getDefaultCard(tenantId: string, userId: string): Promise<CardRecord | null>;
  setDefaultCard(tenantId: string, userId: string, cardId: string): Promise<boolean>;
  /**
   * Remove the card from use. Keep only a pending external metadata reference until
   * the provider confirms deletion.
   */
  deactivateCard(
    tenantId: string,
    userId: string,
    cardId: string,
    pendingMetadataRef?: string | null,
  ): Promise<boolean>;
  pendingMetadataDeletes(afterId: string | null, limit: number): Promise<PendingMetadataDelete[]>;
  completeMetadataDelete(pending: PendingMetadataDelete): Promise<void>;
  /** Key maintenance only: every tenant's cards that still hold a vault reference, by id. */
  listCardVaultRefs(afterId: string | null, limit: number): Promise<CardVaultRef[]>;
  /** Swap a card's vault reference, only while it still holds `from`. */
  replaceCardVaultRef(
    tenantId: string,
    cardId: string,
    from: string,
    to: string,
    field?: CardRefField,
  ): Promise<boolean>;

  insertMandate(mandate: MandateRecord): Promise<void>;
  getMandate(tenantId: string, mandateId: string): Promise<MandateRecord | null>;
  consumeMandate(tenantId: string, mandateId: string, now: Date): Promise<MandateRecord | null>;

  /** Serialize the key check and insert with revocation and its sweep of open tokens. */
  insertRevealToken(token: RevealTokenRecord, clock: Clock): Promise<RevealTokenInsertResult>;
  getRevealToken(tokenHash: string): Promise<RevealTokenRecord | null>;
  /** Atomically check the issuing key and consume the stored token bound to this user. */
  consumeRevealToken(
    token: RevealTokenRecord,
    userId: string,
    clock: Clock,
  ): Promise<RevealTokenRecord | null>;
  /**
   * Ends the tenant's open reveal tokens at `at`: those that are not consumed and expire
   * later. Answers how many it ended.
   */
  expireRevealTokens(tenantId: string, at: Date): Promise<number>;

  // Retention purge. Each call deletes at most `limit` rows, the oldest first, and answers
  // how many it deleted. Each one checks its references before deleting.
  /** Reveal tokens that expired before `cutoff`. */
  purgeRevealTokens(cutoff: Date, limit: number): Promise<number>;
  /** Mandates created before `cutoff` that no reveal token names. */
  purgeMandates(cutoff: Date, limit: number): Promise<number>;
  /** Deleted cards last updated before `cutoff` that no mandate or reveal token names. */
  purgeInactiveCards(cutoff: Date, limit: number): Promise<number>;

  ping(): Promise<boolean>;
}
