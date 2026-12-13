import { PGlite } from '@electric-sql/pglite';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { beforeAll, describe, expect, it } from 'vitest';
import * as schema from './schema.js';

// Starting a database takes a few seconds, more on a busy machine.
const SLOW_MS = 30_000;

/** Every index of the application's tables, by name, as the database describes it. */
async function indexesOf(client: PGlite): Promise<Record<string, string>> {
  const { rows } = await client.query<{ indexname: string; indexdef: string }>(
    `select indexname, indexdef from pg_indexes where schemaname = 'public'`,
  );
  return Object.fromEntries(rows.map((row) => [row.indexname, row.indexdef]));
}

describe('the indexes after migrating', () => {
  let migrated: Record<string, string>;

  beforeAll(async () => {
    const client = new PGlite();
    await migrate(drizzle(client, { schema }), { migrationsFolder: 'drizzle' });
    migrated = await indexesOf(client);
  }, SLOW_MS);

  // The purge takes the oldest rows of a table first and leaves a row that another table
  // still names. Without these each batch reads whole tables.
  it.each([
    [
      'reveal tokens by expiry',
      'reveal_tokens_expires_idx',
      'reveal_tokens USING btree (expires_at)',
    ],
    ['mandates by creation', 'mandates_created_idx', 'mandates USING btree (created_at)'],
    [
      'deleted cards by their last update',
      'cards_inactive_updated_idx',
      'cards USING btree (updated_at) WHERE (is_active = false)',
    ],
    ['audit rows by age', 'reveal_events_created_idx', 'reveal_events USING btree (created_at)'],
    [
      'the reveal tokens of a mandate',
      'reveal_tokens_mandate_idx',
      'reveal_tokens USING btree (mandate_id)',
    ],
    [
      'the reveal tokens of a card',
      'reveal_tokens_card_idx',
      'reveal_tokens USING btree (card_id)',
    ],
    ['the mandates of a card', 'mandates_card_idx', 'mandates USING btree (card_id)'],
  ])('lets the purge find %s', (_lookup, name, definition) => {
    expect(migrated[name]).toBe(`CREATE INDEX ${name} ON public.${definition}`);
  });

  it(
    'are the indexes that the schema declares',
    async () => {
      const client = new PGlite();
      const statements = await generateMigration(
        generateDrizzleJson({}),
        generateDrizzleJson(schema),
      );
      for (const statement of statements) await client.exec(statement);

      expect(migrated).toEqual(await indexesOf(client));
    },
    SLOW_MS,
  );
});
