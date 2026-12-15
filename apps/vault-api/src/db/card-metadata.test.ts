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
    const write = vi.spyOn(vault, 'store').mockRejectedValueOnce(new Error('vault offline'));
    await expect(migrateCardMetadata(db, vault)).rejects.toThrow(
      /migration failed for tenant .* card /,
    );
    await migrateCardMetadata(db, vault);
    await migrateCardMetadata(db, vault);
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
      if (row.userId === 'active') {
        expect(await readMetadata(vault, row)).toEqual({
          card_holder: 'Ada',
          email: 'ada@example.com',
          billing: { line1: '3 Main St', city: 'London', zip_code: 'SW1A 1AA', country: 'UK' },
        });
      } else expect(row.metadataRef).toBeNull();
    }
    await expect(
      db.update(schema.cards).set({ email: 'plaintext@example.com' }),
    ).rejects.toMatchObject({
      cause: { constraint: 'cards_no_plaintext_metadata' },
    });
  } finally {
    await client.close();
  }
});
