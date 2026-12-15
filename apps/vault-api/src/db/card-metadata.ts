import { and, asc, eq, gt, sql } from 'drizzle-orm';
import { containsCardData, metadataInput } from '../card-metadata.js';
import type { VaultProvider } from '../vault/provider.js';
import type { Database } from './client.js';
import { cards } from './schema.js';

function legacyText(field: string, value: string | null): string | undefined {
  return value && !containsCardData(value, field) ? value : undefined;
}

async function sealLegacyMetadata(row: typeof cards.$inferSelect, vault: VaultProvider) {
  if (!row.isActive) return null;
  const input = metadataInput(row.tenantId, row.id, {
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
  return input ? (await vault.store(input)).vaultRef : null;
}

// Each row commits independently. Concurrent replicas recheck the predicate after the lock,
// and a restart skips rows that committed before the interruption.
export async function migrateCardMetadata(db: Database, vault: VaultProvider): Promise<void> {
  const pending = await db.select({ exists: sql<number>`1` }).from(sql`pg_constraint`).where(sql`
    conrelid = 'cards'::regclass
    and conname = 'cards_no_plaintext_metadata' and not convalidated
  `);
  if (!pending.length) return;

  let after: string | undefined;
  for (;;) {
    let context: string | undefined;
    const id: string | undefined = await db
      .transaction(async (tx) => {
        const [row] = await tx
          .select()
          .from(cards)
          .where(
            and(
              sql`num_nonnulls(${cards.cardholderName}, ${cards.email}, ${cards.billingLine1}, ${cards.billingCity}, ${cards.billingState}, ${cards.billingZip}, ${cards.billingCountry}) > 0`,
              after ? gt(cards.id, after) : undefined,
            ),
          )
          .orderBy(asc(cards.id))
          .limit(1)
          .for('update');
        if (!row) return;
        context = `tenant ${row.tenantId} card ${row.id}`;
        const metadataRef = await sealLegacyMetadata(row, vault);
        await tx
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
          .where(eq(cards.id, row.id));
        return row.id;
      })
      .catch((cause: unknown) => {
        if (!context) throw cause;
        throw new Error(`Card metadata migration failed for ${context}`, { cause });
      });
    if (!id) break;
    after = id;
  }
  await db.execute(sql`alter table cards validate constraint cards_no_plaintext_metadata`);
}
