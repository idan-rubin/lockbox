export type ApiKeyKind = 'secret' | 'public';

export interface ApiKeyRecord {
  id: string;
  tenantId: string;
  kind: ApiKeyKind;
  keyHash: string;
  mode: string;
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
  cardholderName: string | null;
  email: string | null;
  billingLine1: string | null;
  billingCity: string | null;
  billingState: string | null;
  billingZip: string | null;
  billingCountry: string | null;
  isDefault: boolean;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/** A stored card's vault reference, as key maintenance reads it. */
export interface CardVaultRef {
  id: string;
  tenantId: string;
  vaultRef: string;
}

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
  tenantId: string;
  userId: string;
  mandateId: string;
  cardId: string;
  expiresAt: Date;
  consumedAt: Date | null;
  createdAt: Date;
}

/**
 * Persistence boundary. Implemented in-memory (dev/test) and over Postgres (prod).
 * Every read/write is scoped by `tenantId` — never trust `userId` alone for isolation.
 */
export interface Store {
  findApiKeyByHash(keyHash: string): Promise<ApiKeyRecord | null>;
  insertApiKey(key: ApiKeyRecord): Promise<void>;

  insertCard(card: CardRecord): Promise<void>;
  getCard(tenantId: string, userId: string, cardId: string): Promise<CardRecord | null>;
  getCardByIdForTenant(tenantId: string, cardId: string): Promise<CardRecord | null>;
  listActiveCards(tenantId: string, userId: string): Promise<CardRecord[]>;
  getDefaultCard(tenantId: string, userId: string): Promise<CardRecord | null>;
  setDefaultCard(tenantId: string, userId: string, cardId: string): Promise<void>;
  /** Soft-delete + crypto-shred a card: mark inactive and clear the stored vault reference. */
  deactivateCard(tenantId: string, userId: string, cardId: string): Promise<boolean>;
  /** Key maintenance only: every tenant's cards that still hold a vault reference, by id. */
  listCardVaultRefs(afterId: string | null, limit: number): Promise<CardVaultRef[]>;
  /** Swap a card's vault reference, only while it still holds `from`. */
  replaceCardVaultRef(tenantId: string, cardId: string, from: string, to: string): Promise<boolean>;

  insertMandate(mandate: MandateRecord): Promise<void>;
  getMandate(tenantId: string, mandateId: string): Promise<MandateRecord | null>;
  consumeMandate(tenantId: string, mandateId: string, now: Date): Promise<MandateRecord | null>;

  insertRevealToken(token: RevealTokenRecord): Promise<void>;
  getRevealToken(tokenHash: string): Promise<RevealTokenRecord | null>;
  /** Atomically consume a single-use token bound to userId. Returns the row on success, else null. */
  consumeRevealToken(
    tokenHash: string,
    userId: string,
    now: Date,
  ): Promise<RevealTokenRecord | null>;

  ping(): Promise<boolean>;
}
