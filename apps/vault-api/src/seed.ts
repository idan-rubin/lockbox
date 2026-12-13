import {
  createBackends,
  ensureSeedTenants,
  isSeeded,
  seedNotes,
  type SeedTenant,
} from './backends.js';
import { loadConfig } from './config.js';
import { describeError } from './logging.js';
import { parseSeed, readSeedSource } from './seed-input.js';

// One-shot, idempotent tenant key provisioning. scripts/seed-tenant.sh pipes the seed to
// `node dist/seed.js` inside a running vault pod, so the keys never land in a manifest:
//   [{"tenantId":"<uuid>","publicKey":"pk_...","secretKey":"sk_...","mode":"live"}]
// tenantId is a UUID and each key has at least 32 characters. Each tenant gets its row, and its
// public + secret key pair is hashed and inserted if absent. Re-runnable: a key that is already
// stored stays as it is, and a line on standard error says so when it is revoked. A key that is
// stored for another tenant or as another kind of key cannot be seeded: the run ends with 1.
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
  let complete: boolean;
  try {
    const seeded = await ensureSeedTenants(backends.store, seeds);
    const done = seeded.filter(isSeeded).map((tenant) => tenant.tenantId);
    if (done.length > 0) console.log(`seeded ${done.length} tenant(s): ${done.join(', ')}`);
    for (const note of seedNotes(seeded)) console.error(note);
    complete = done.length === seeded.length;
  } finally {
    await backends.dispose();
  }
  if (!complete) process.exit(1);
}

main().catch((err: unknown) => {
  console.error(describeError(err));
  process.exit(1);
});
