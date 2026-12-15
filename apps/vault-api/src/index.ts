import { buildApp } from './app.js';
import { flushAdminAudits } from './audit/admin.js';
import { createBackends, seedApiKeys } from './backends.js';
import { configWarnings, loadConfig } from './config.js';
import { describeError, RedisErrorLog } from './logging.js';
import { purgeExpired, schedulePurge } from './retention.js';

async function main(): Promise<void> {
  const config = loadConfig();
  // The cache client can report errors before the app and its logger exist. They are held
  // until then.
  const redisErrors = new RedisErrorLog();
  const backends = await createBackends(config, redisErrors);
  await seedApiKeys(backends.store, config);
  const { app, audit, vault } = await buildApp({
    config,
    store: backends.store,
    cvv: backends.cvv,
    audit: backends.audit,
    revocations: backends.revocations,
    rateLimitRedis: backends.redis,
  });
  const migration = new AbortController();
  const stopMigration = () => migration.abort();
  process.once('SIGINT', stopMigration);
  process.once('SIGTERM', stopMigration);
  try {
    await backends.migrateCardMetadata?.(vault, app.log, migration.signal);
  } finally {
    process.off('SIGINT', stopMigration);
    process.off('SIGTERM', stopMigration);
  }
  if (migration.signal.aborted) {
    app.log.info('card_metadata_migration_stopped');
    await app.close();
    await backends.dispose();
    return;
  }
  redisErrors.logTo(app.log);
  if (config.LOCKBOX_ALLOW_LOCAL_KMS) {
    app.log.warn('local_kms_allowed_for_development');
  }
  for (const warning of configWarnings(config)) app.log.warn(warning);

  let stopPurge = (): void => undefined;
  const SHUTDOWN_TIMEOUT_MS = 10_000;
  const shutdown = (signal: string) => {
    app.log.info({ signal }, 'shutting_down');
    stopPurge();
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

  // Every replica runs the purge. It only deletes what is past retention, so that is safe.
  // Its audit row goes through the app's audit store, which logs it and counts a failed write.
  stopPurge = schedulePurge({
    run: async () => {
      if (!(await flushAdminAudits({ store: backends.store, audit }))) {
        app.log.error('admin_audit_delivery_failed');
      }
      return purgeExpired({ store: backends.store, audit, vault, logger: app.log }, new Date(), {
        retentionDays: config.LOCKBOX_RETENTION_DAYS,
        auditRetentionDays: config.LOCKBOX_AUDIT_RETENTION_DAYS,
      });
    },
    logger: app.log,
  });
}

main().catch((err: unknown) => {
  console.error(describeError(err));
  process.exit(1);
});
