import { createBackends, ensureSeedTenants, type SeedTenant } from './backends.js';
import { loadConfig } from './config.js';

// One-shot, idempotent tenant key provisioning. Run as a Job after deploy:
//   LOCKBOX_SEED='[{"tenantId":"<uuid>","publicKey":"pk_...","secretKey":"sk_...","mode":"live"}]'
// Each tenant's public + secret key pair is hashed and inserted if absent. Re-runnable.
async function main(): Promise<void> {
  const raw = process.env.LOCKBOX_SEED;
  if (raw === undefined || raw === '') {
    console.error('LOCKBOX_SEED is required: JSON array of {tenantId,publicKey,secretKey,mode?}');
    process.exit(1);
  }

  const seeds = JSON.parse(raw) as SeedTenant[];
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
