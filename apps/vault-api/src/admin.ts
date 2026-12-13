import { isAdminCommand, isAdminInvocation, runAdmin, USAGE } from './admin/commands.js';
import { LoggingAuditStore } from './audit/store.js';
import { createBackends } from './backends.js';
import { loadConfig } from './config.js';
import { createLogger, describeError } from './logging.js';
import { createVaultProvider } from './vault/factory.js';

// Operator commands, run inside a vault pod:
//   node dist/admin.js verify-keys   which key wrapped each stored card, and whether it decrypts
//   node dist/admin.js rewrap-keys   move cards wrapped by the previous key to the current one
//   node dist/admin.js purge         delete rows that are past their retention period
// The report goes to standard output, one line for each card with a problem to standard error.
// Tenants and their API keys (admin/keys.ts has the arguments of each):
//   issue-key, rotate-key        print a new secret key once, on standard output
//   list-keys, revoke-key, set-tenant-status
async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const [command] = args;
  // Checked before anything is loaded: connecting to the database also migrates it.
  if (!isAdminCommand(command) || !isAdminInvocation(args)) {
    console.error(USAGE);
    return 2;
  }
  const config = loadConfig();
  // Without a database the store is an empty one in memory, which would pass every check.
  if (!config.DATABASE_URL) {
    console.error(`${command} has no database to check: DATABASE_URL is not set`);
    return 2;
  }
  const backends = await createBackends(config);
  try {
    // The purge writes its audit row the way the server does: the row is logged, and a write
    // that fails is logged and counted. The log goes to standard error, beside the report.
    const audit =
      command === 'purge'
        ? new LoggingAuditStore(backends.audit, createLogger(config, process.stderr))
        : backends.audit;
    return await runAdmin(args, {
      store: backends.store,
      vault: createVaultProvider(config),
      audit,
      now: () => new Date(),
      retention: {
        retentionDays: config.LOCKBOX_RETENTION_DAYS,
        auditRetentionDays: config.LOCKBOX_AUDIT_RETENTION_DAYS,
      },
      out: (line) => console.log(line),
      err: (line) => console.error(line),
    });
  } finally {
    await backends.dispose();
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(describeError(err));
    process.exit(1);
  },
);
