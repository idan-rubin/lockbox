import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { AdminChange } from '../store/types.js';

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
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    /** Comma separated address ranges the key may be used from; null allows any address. */
    allowedCidrs: text('allowed_cidrs'),
  },
  (t) => [uniqueIndex('api_keys_key_hash_idx').on(t.keyHash)],
);

/** A slot held while the vault stores a card. Never expose it as a saved card. */
export const cardReservations = pgTable(
  'card_reservations',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    userId: text('user_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('card_reservations_tenant_user_idx').on(t.tenantId, t.userId)],
);

/** A saved card. Separate references let the card list read a name without opening the PAN. */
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
    metadataRef: text('metadata_ref'),
    // Only the upgrade from plaintext storage reads these columns.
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
    check(
      'cards_no_plaintext_metadata',
      sql`num_nonnulls(${t.cardholderName}, ${t.email}, ${t.billingLine1}, ${t.billingCity}, ${t.billingState}, ${t.billingZip}, ${t.billingCountry}) = 0`,
    ),
    check('cards_default_active', sql`not ${t.isDefault} or ${t.isActive}`),
    index('cards_tenant_user_idx').on(t.tenantId, t.userId),
    // At most one default card per (tenant, user): enforced at the DB so concurrent
    // default-card elections cannot both win.
    uniqueIndex('cards_one_default_idx')
      .on(t.tenantId, t.userId)
      .where(sql`${t.isDefault} = true`),
    // The retention purge takes deleted cards in the order of their last update.
    index('cards_inactive_updated_idx')
      .on(t.updatedAt)
      .where(sql`${t.isActive} = false`),
  ],
);

/** Per-transaction authorization (lightweight; mirrors the legacy vault's mandate). */
export const mandates = pgTable(
  'mandates',
  {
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
  },
  // The retention purge takes mandates by age, and looks up the mandates of a card.
  (t) => [index('mandates_created_idx').on(t.createdAt), index('mandates_card_idx').on(t.cardId)],
);

/** Single-use reveal tokens are tied to the secret key that authorized their issue. */
export const revealTokens = pgTable(
  'reveal_tokens',
  {
    tokenHash: text('token_hash').primaryKey(),
    keyId: uuid('key_id')
      .notNull()
      .references(() => apiKeys.id),
    tenantId: uuid('tenant_id').notNull(),
    userId: text('user_id').notNull(),
    mandateId: uuid('mandate_id')
      .notNull()
      .references(() => mandates.id),
    cardId: uuid('card_id').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  // The retention purge takes tokens by expiry, and looks up the tokens of a mandate or a card.
  (t) => [
    index('reveal_tokens_expires_idx').on(t.expiresAt),
    index('reveal_tokens_mandate_idx').on(t.mandateId),
    index('reveal_tokens_card_idx').on(t.cardId),
  ],
);

// Written in the same transaction as the admin change. Delivery uses id as the audit row id.
export const pendingAdminAudits = pgTable('pending_admin_audits', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  event: text('event').$type<AdminChange['event']>().notNull(),
  reason: text('reason').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
});

// Audit trail (PCI-DSS Req 10). Rows are only ever inserted, and removed by the retention
// purge once they are older than the audit retention period. Never carries PAN/CVV/token.
// The table keeps its first name; it holds every audit event, not only reveals.
export const revealEvents = pgTable(
  'reveal_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Null when the request could not be tied to a tenant (an unknown token or credential). */
    tenantId: uuid('tenant_id'),
    /** The user the credential or token is bound to; null when that is not known. */
    userId: text('user_id'),
    mandateId: uuid('mandate_id'),
    cardId: uuid('card_id'),
    event: text('event').notNull(),
    outcome: text('outcome').notNull(),
    reason: text('reason'),
    tokenHashPrefix: text('token_hash_prefix'),
    requesterIp: text('requester_ip'),
    requestId: text('request_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** A verified match to the bound user. Never an unverified header. */
    presentedUserId: text('presented_user_id'),
    /** Who acted: 'key:<api key id>', 'session:<session id>', 'admin-cli' or 'system'. */
    actor: text('actor'),
  },
  (t) => [
    index('reveal_events_tenant_created_idx').on(t.tenantId, t.createdAt),
    // The retention purge takes audit rows by age, whatever their tenant.
    index('reveal_events_created_idx').on(t.createdAt),
  ],
);
