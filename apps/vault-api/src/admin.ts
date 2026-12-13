import { createHash } from 'node:crypto';
import { text } from 'node:stream/consumers';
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
  // A distinct command makes older images fail closed. They ignore extra verify-keys flags.
  const retiring = args.length === 1 && args[0] === 'verify-keys-for-retirement';
  if (retiring) args[0] = 'verify-keys';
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
  if (retiring) {
    // Compare the exact settings that deploy.sh will write, before connecting or migrating.
    // NUL separates environment values unambiguously. Only the digest travels over stdin.
    const actual = createHash('sha256')
      .update(
        [
          config.DATABASE_URL,
          process.env.LOCKBOX_TRANSIT_ADDR,
          config.LOCKBOX_TRANSIT_KEY_NAME,
        ].join('\0'),
      )
      .digest('hex');
    if (
      config.LOCKBOX_VAULT_PROVIDER !== 'envelope' ||
      config.LOCKBOX_KMS !== 'transit' ||
      !config.LOCKBOX_TRANSIT_ADDR ||
      actual !== (await text(process.stdin)).trim()
    ) {
      console.error('Key retirement requires the target database and Transit key in this pod');
      return 2;
    }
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
