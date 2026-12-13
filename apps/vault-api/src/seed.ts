import { createBackends, ensureSeedTenants, type SeedTenant } from './backends.js';
import { loadConfig } from './config.js';
import { parseSeed, readSeedSource } from './seed-input.js';

// One-shot, idempotent tenant key provisioning. scripts/seed-tenant.sh pipes the seed to
// `node dist/seed.js` inside a running vault pod, so the keys never land in a manifest:
//   [{"tenantId":"<uuid>","publicKey":"pk_...","secretKey":"sk_...","mode":"live"}]
// Each tenant's public + secret key pair is hashed and inserted if absent. Re-runnable.
async function main(): Promise<void> {
  const raw = await readSeedSource(process.env, process.stdin);
  if (raw.trim() === '') {
    console.error(
      'A seed is required on standard input or in LOCKBOX_SEED: ' +
        'JSON array of {tenantId,publicKey,secretKey,mode?}',
    );
    process.exit(1);
  }

  let seeds: SeedTenant[];
  try {
    seeds = parseSeed(raw);
  } catch (err) {
    // Only the message: it names an entry and a field, never what the seed holds.
    console.error(err instanceof Error ? err.message : 'The seed could not be read');
    process.exit(1);
  }
  const config = loadConfig();
  const backends = await createBackends(config);
  try {
    await ensureSeedTenants(backends.store, seeds);
    console.log(`seeded ${seeds.length} tenant(s): ${seeds.map((s) => s.tenantId).join(', ')}`);
  } finally {
    await backends.dispose();
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
