import { and, asc, eq, gt, sql } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { containsCardData, storedMetadataInput } from '../card-metadata.js';
import { databaseErrorCode } from '../errors.js';
import type { VaultProvider } from '../vault/provider.js';
import type { Database } from './client.js';
import { cards } from './schema.js';

export const MIGRATION_CONCURRENCY = 4;
type Logger = Pick<FastifyBaseLogger, 'warn' | 'error' | 'info'>;
type Card = typeof cards.$inferSelect;
type CardIdentity = Pick<Card, 'id' | 'tenantId'>;
const hasPlaintext = sql`num_nonnulls(${cards.cardholderName}, ${cards.email}, ${cards.billingLine1}, ${cards.billingCity}, ${cards.billingState}, ${cards.billingZip}, ${cards.billingCountry}) > 0`;

function legacyMetadata(row: Card, omitted: string[]) {
  function legacyText(field: string, value: string | null) {
    if (value === null) return undefined;
    if (row.isActive && !containsCardData(value, field)) return value;
    omitted.push(field);
    return undefined;
  }

  return storedMetadataInput(row.tenantId, row.id, {
    card_holder: legacyText('card_holder', row.cardholderName) ?? '',
    email: legacyText('email', row.email),
    billing: {
      line1: legacyText('line1', row.billingLine1),
      city: legacyText('city', row.billingCity),
      state: legacyText('state', row.billingState),
      zip_code: legacyText('zip_code', row.billingZip),
      country: legacyText('country', row.billingCountry),
    },
  });
}

async function migrateCard(db: Database, vault: VaultProvider, logger: Logger, card: CardIdentity) {
  const { id: cardId, tenantId } = card;
  const match = and(eq(cards.id, cardId), eq(cards.tenantId, tenantId));
  const omitted: string[] = [];
  let metadataRef: string | null = null;
  let updated: boolean;
  try {
    updated = await db.transaction(async (tx) => {
      // A concurrent replica may already have migrated the row since we read the page.
      const [row] = await tx.select().from(cards).where(and(match, hasPlaintext)).for('update');
      if (!row) return false;
      const input = legacyMetadata(row, omitted);
      if (input) {
        if (vault.storesExternally) {
          logger.info({ tenantId, cardId }, 'card_metadata_write_started');
        }
        metadataRef = (await vault.store({ ...input, idempotencyKey: cardId })).vaultRef;
      }
      const [saved] = await tx
        .update(cards)
        .set({
          metadataRef,
          cardholderName: null,
          email: null,
          billingLine1: null,
          billingCity: null,
          billingState: null,
          billingZip: null,
          billingCountry: null,
        })
        .where(match)
        .returning({ id: cards.id });
      if (!saved) throw new Error('Card metadata update did not apply');
      return true;
    });
  } catch (cause) {
    logger.error(
      { tenantId, cardId, code: databaseErrorCode(cause) },
      'card_metadata_migration_failed',
    );
    const vaultRef = metadataRef;
    if (vaultRef !== null) {
      try {
        // Another replica can reuse the same provider object as soon as we roll back.
        // Keep the row locked from the reference check through the provider delete.
        await db.transaction(async (tx) => {
          const [stored] = await tx
            .select({ metadataRef: cards.metadataRef })
            .from(cards)
            .where(match)
            .for('update');
          if (!stored) throw new Error('Missing card during metadata cleanup');
          if (stored.metadataRef !== vaultRef) await vault.delete({ tenantId, vaultRef });
        });
      } catch {
        logger.error({ tenantId, cardId }, 'card_metadata_cleanup_unconfirmed');
      }
    }
    throw new Error(`Card metadata migration failed for tenant ${tenantId} card ${cardId}`, {
      cause,
    });
  }
  if (metadataRef && vault.storesExternally) {
    logger.info({ tenantId, cardId }, 'card_metadata_write_committed');
  }
  for (const field of omitted) {
    logger.warn({ tenantId, cardId, field }, 'card_metadata_field_omitted');
  }
  return updated;
}

export async function migrateCardMetadata(
  db: Database,
  vault: VaultProvider,
  logger: Logger,
  signal?: AbortSignal,
): Promise<void> {
  const pending = await db.select({ exists: sql<number>`1` }).from(sql`pg_constraint`).where(sql`
    conrelid = 'cards'::regclass
    and conname = 'cards_no_plaintext_metadata' and not convalidated
  `);
  if (!pending.length) return;

  let after: string | undefined;
  let migrated = 0;
  for (;;) {
    if (signal?.aborted) return;
    const page: CardIdentity[] = await db
      .select({ id: cards.id, tenantId: cards.tenantId })
      .from(cards)
      .where(and(hasPlaintext, after ? gt(cards.id, after) : undefined))
      .orderBy(asc(cards.id))
      .limit(100);
    if (!page.length) break;
    for (let i = 0; i < page.length; i += MIGRATION_CONCURRENCY) {
      if (signal?.aborted) return;
      const batch = page.slice(i, i + MIGRATION_CONCURRENCY);
      const results = await Promise.allSettled(
        batch.map((card) => migrateCard(db, vault, logger, card)),
      );
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
        if (result.value) migrated += 1;
      }
    }
    logger.info({ migrated }, 'card_metadata_migration_progress');
    after = page.at(-1)?.id;
  }
  await db.execute(sql`alter table cards validate constraint cards_no_plaintext_metadata`);
}
