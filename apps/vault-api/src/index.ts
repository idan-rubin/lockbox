import { buildApp } from './app.js';
import { createBackends, seedApiKeys } from './backends.js';
import { loadConfig } from './config.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const backends = await createBackends(config);
  await seedApiKeys(backends.store, config);
  const { app } = await buildApp({
    config,
    store: backends.store,
    cvv: backends.cvv,
    audit: backends.audit,
    revocations: backends.revocations,
    rateLimitRedis: backends.redis,
  });
  if (config.LOCKBOX_ALLOW_LOCAL_KMS) {
    app.log.warn('local_kms_allowed_for_development');
  }

  const SHUTDOWN_TIMEOUT_MS = 10_000;
  const shutdown = (signal: string) => {
    app.log.info({ signal }, 'shutting_down');
    // Force-exit if draining stalls so a hung pool can't keep decrypted secrets resident.
    setTimeout(() => process.exit(1), SHUTDOWN_TIMEOUT_MS).unref();
    void app
      .close()
      .then(() => backends.dispose())
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  await app.listen({ host: config.HOST, port: config.PORT });
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
