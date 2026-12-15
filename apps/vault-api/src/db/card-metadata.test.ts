import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { expect, it, vi } from 'vitest';
import { readMetadata } from '../card-metadata.js';
import { LocalKms } from '../crypto/kms.js';
import { EnvelopeVaultProvider } from '../vault/envelope.js';
import { migrateCardMetadata } from './card-metadata.js';
import type { Database } from './client.js';
import * as schema from './schema.js';

function migrationLog() {
  return { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
}

it('seals legacy metadata before serving, resumes after failure and refuses plaintext writes', async () => {
  const client = new PGlite();
  try {
    const db = drizzle(client, { schema }) as unknown as Database;
    await client.exec(await readFile('drizzle/0000_init.sql', 'utf8'));
    await client.exec(`
      insert into cards (tenant_id,user_id,vault_ref,last4,brand,exp_month,exp_year,
        cardholder_name,email,billing_line1,billing_city,billing_state,billing_zip,billing_country,is_active)
      values
        (gen_random_uuid(),'active','ref','4242','visa',12,2030,'Ada','ada@example.com','3 Main St','London','CVV: 123','SW1A 1AA','UK',true),
        (gen_random_uuid(),'deleted','','','visa',0,0,'Former',null,null,null,null,null,null,false),
        (gen_random_uuid(),'invalid','ref','4242','visa',12,2030,'4242424242424242',null,null,'123',null,null,null,true);
    `);
    await client.exec(await readFile('drizzle/0003_protect_card_metadata.sql', 'utf8'));
    const vault = new EnvelopeVaultProvider(new LocalKms('current', 'test-key'));
    const log = migrationLog();
    const write = vi.spyOn(vault, 'store').mockRejectedValueOnce(new Error('vault offline'));
    await expect(migrateCardMetadata(db, vault, log)).rejects.toThrow(
      /migration failed for tenant .* card /,
    );
    await migrateCardMetadata(db, vault, log);
    await migrateCardMetadata(db, vault, log);
    expect(write).toHaveBeenCalledTimes(2);
    const rows = await db.select().from(schema.cards);
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row).toMatchObject({
        cardholderName: null,
        email: null,
        billingLine1: null,
        billingCity: null,
        billingState: null,
        billingZip: null,
        billingCountry: null,
      });
      const fields =
        row.userId === 'active'
          ? ['state']
          : row.userId === 'invalid'
            ? ['card_holder', 'city']
            : ['card_holder'];
      for (const field of fields) {
        expect(log.warn).toHaveBeenCalledWith(
          { tenantId: row.tenantId, cardId: row.id, field },
          'card_metadata_field_omitted',
        );
      }
      if (row.userId === 'active') {
        expect(await readMetadata(vault, row)).toEqual({
          card_holder: 'Ada',
          email: 'ada@example.com',
          billing: { line1: '3 Main St', city: 'London', zip_code: 'SW1A 1AA', country: 'UK' },
        });
      } else expect(row.metadataRef).toBeNull();
    }
    expect(log.warn).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(log.warn.mock.calls)).not.toMatch(/Ada|Former|4242424242424242|CVV: 123/);
    await expect(
      db.update(schema.cards).set({ email: 'plaintext@example.com' }),
    ).rejects.toMatchObject({
      cause: { constraint: 'cards_no_plaintext_metadata' },
    });
  } finally {
    await client.close();
  }
});

async function existingCard() {
  const client = new PGlite();
  const db = drizzle(client, { schema }) as unknown as Database;
  await client.exec(await readFile('drizzle/0000_init.sql', 'utf8'));
  await client.exec(`
    insert into cards (tenant_id,user_id,vault_ref,last4,brand,exp_month,exp_year,
      cardholder_name,email,billing_line1,billing_city,billing_country)
    values (gen_random_uuid(),'user','ref','4242','visa',12,2030,
      'Ada','placid2020@example.com','Avenida del Cid 123','Lake Placid 12946','840');
  `);
  await client.exec(await readFile('drizzle/0003_protect_card_metadata.sql', 'utf8'));
  const [row] = await db.select().from(schema.cards);
  if (!row) throw new Error('Missing fixture');
  const vault = new EnvelopeVaultProvider(new LocalKms('current', 'test-key'));
  const log = migrationLog();
  return { client, db, row, vault, log };
}

it('removes an uncommitted vault write and keeps the original details for the next start', async () => {
  const { client, db, row, vault, log } = await existingCard();
  try {
    await client.exec(`
      create function refuse_update() returns trigger language plpgsql as $$
      begin raise exception 'must never log %', OLD.email; end $$;
      create trigger fail_update before update on cards for each row execute function refuse_update()
    `);
    const remove = vi.spyOn(vault, 'delete');
    vi.spyOn(vault, 'store').mockResolvedValueOnce({ vaultRef: 'temporary-ref' });
    await expect(migrateCardMetadata(db, vault, log)).rejects.toThrow('migration failed');
    expect(remove).toHaveBeenCalledExactlyOnceWith({
      tenantId: row.tenantId,
      vaultRef: 'temporary-ref',
    });
    expect(log.error).toHaveBeenCalledWith(
      { tenantId: row.tenantId, cardId: row.id, code: 'P0001' },
      'card_metadata_migration_failed',
    );
    expect(JSON.stringify(log.error.mock.calls)).not.toContain(row.email);
    expect(await db.select().from(schema.cards)).toEqual([row]);
    await client.exec('drop trigger fail_update on cards');
    await migrateCardMetadata(db, vault, log);
    const [updated] = await db.select().from(schema.cards);
    if (!updated) throw new Error('Missing migrated card');
    expect(await readMetadata(vault, updated)).toEqual({
      card_holder: row.cardholderName,
      email: row.email,
      billing: { line1: row.billingLine1, city: row.billingCity, country: row.billingCountry },
    });
    expect(log.warn).not.toHaveBeenCalled();
  } finally {
    await client.close();
  }
});

it('retains a committed vault object if the database reply is lost', async () => {
  const { client, db, vault, log } = await existingCard();
  try {
    const run = db.transaction.bind(db);
    vi.spyOn(db, 'transaction').mockImplementationOnce(async (work) => {
      await run(work);
      throw new Error('connection lost after commit');
    });
    const remove = vi.spyOn(vault, 'delete');
    const save = vi.spyOn(vault, 'store');
    await expect(migrateCardMetadata(db, vault, log)).rejects.toThrow('migration failed');
    await migrateCardMetadata(db, vault, log);
    expect(remove).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledTimes(1);
    const [stored] = await db.select().from(schema.cards);
    if (!stored) throw new Error('Missing migrated card');
    expect((await readMetadata(vault, stored)).card_holder).toBe('Ada');
  } finally {
    await client.close();
  }
});
