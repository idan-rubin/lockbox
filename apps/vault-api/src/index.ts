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
  });

  const shutdown = (signal: string) => {
    app.log.info({ signal }, 'shutting_down');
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
