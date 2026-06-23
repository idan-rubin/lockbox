import { sql } from 'drizzle-orm';
import {
  boolean,
  index,
  integer,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/** A consuming product (e.g. each app gets its own tenant + key pair). */
export const tenants = pgTable('tenants', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  status: text('status').notNull().default('active'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/** API keys. Secret keys mint reveal tokens; public keys tokenize/manage but never reveal. */
export const apiKeys = pgTable(
  'api_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull(),
    kind: text('kind').notNull(),
    keyHash: text('key_hash').notNull(),
    mode: text('mode').notNull().default('live'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('api_keys_key_hash_idx').on(t.keyHash)],
);

/** A saved card. The PAN lives in the vault provider; we keep only a reference + metadata. */
export const cards = pgTable(
  'cards',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull(),
    userId: text('user_id').notNull(),
    vaultRef: text('vault_ref').notNull(),
    last4: text('last4').notNull(),
    brand: text('brand').notNull(),
    expMonth: integer('exp_month').notNull(),
    expYear: integer('exp_year').notNull(),
    cardholderName: text('cardholder_name'),
    email: text('email'),
    billingLine1: text('billing_line1'),
    billingCity: text('billing_city'),
    billingState: text('billing_state'),
    billingZip: text('billing_zip'),
    billingCountry: text('billing_country'),
    isDefault: boolean('is_default').notNull().default(false),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('cards_tenant_user_idx').on(t.tenantId, t.userId),
    // At most one default card per (tenant, user): enforced at the DB so concurrent
    // default-card elections cannot both win (see VaultService.tokenizeCard).
    uniqueIndex('cards_one_default_idx')
      .on(t.tenantId, t.userId)
      .where(sql`${t.isDefault} = true`),
  ],
);

/** Per-transaction authorization (lightweight; mirrors the legacy vault's mandate). */
export const mandates = pgTable('mandates', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  userId: text('user_id').notNull(),
  /** Optional: the specific card this mandate authorizes; reveal is bound to it when set. */
  cardId: uuid('card_id'),
  product: text('product').notNull(),
  price: numeric('price', { precision: 15, scale: 2 }).notNull(),
  currency: text('currency').notNull(),
  merchant: text('merchant').notNull(),
  merchantLink: text('merchant_link').notNull(),
  productDescription: text('product_description').notNull(),
  mode: text('mode').notNull(),
  requestId: uuid('request_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  /** Set when a reveal succeeds against this mandate; a mandate authorizes at most one reveal. */
  consumedAt: timestamp('consumed_at', { withTimezone: true }),
});

/** Single-use card-reveal tokens. Stored hashed; bound to (tenant, user, mandate, card). */
export const revealTokens = pgTable('reveal_tokens', {
  tokenHash: text('token_hash').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  userId: text('user_id').notNull(),
  mandateId: uuid('mandate_id').notNull(),
  cardId: uuid('card_id').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  consumedAt: timestamp('consumed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// Append-only reveal audit trail (PCI-DSS Req 10). Insert-only; never carries PAN/CVV/token.
export const revealEvents = pgTable(
  'reveal_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull(),
    userId: text('user_id').notNull(),
    mandateId: uuid('mandate_id'),
    cardId: uuid('card_id'),
    event: text('event').notNull(),
    outcome: text('outcome').notNull(),
    reason: text('reason'),
    tokenHashPrefix: text('token_hash_prefix'),
    requesterIp: text('requester_ip'),
    requestId: text('request_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('reveal_events_tenant_created_idx').on(t.tenantId, t.createdAt)],
);
