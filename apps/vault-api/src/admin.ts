import { isAdminCommand, runAdmin, USAGE } from './admin/commands.js';
import { createBackends } from './backends.js';
import { loadConfig } from './config.js';
import { createVaultProvider } from './vault/factory.js';

// Operator commands, run inside a vault pod:
//   node dist/admin.js verify-keys   which key wrapped each stored card, and whether it decrypts
//   node dist/admin.js rewrap-keys   move cards wrapped by the previous key to the current one
// The report goes to standard output, one line for each card with a problem to standard error.
async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const [command] = args;
  // Checked before anything is loaded: connecting to the database also migrates it.
  if (!isAdminCommand(command)) {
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
    return await runAdmin(args, {
      store: backends.store,
      vault: createVaultProvider(config),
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
    console.error(err);
    process.exit(1);
  },
);
