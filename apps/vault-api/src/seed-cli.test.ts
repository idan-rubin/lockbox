import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const APP_DIR = fileURLToPath(new URL('..', import.meta.url));
const SECRET_KEY = 'sk_live_9f3c1a7e5b2d4086';

function seed(env: NodeJS.ProcessEnv) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = execFile(
      process.execPath,
      ['--import', 'tsx', 'src/seed.ts'],
      { cwd: APP_DIR, env },
      (_err, stdout, stderr) => resolve({ code: child.exitCode, stdout, stderr }),
    );
  });
}

describe('seed entry point', { timeout: 30_000 }, () => {
  it('seeds the tenants of a valid seed', async () => {
    const LOCKBOX_SEED = JSON.stringify([
      { tenantId: 'tenant-1', publicKey: 'pk_live_1', secretKey: SECRET_KEY },
    ]);
    const run = await seed({ NODE_ENV: 'test', LOCKBOX_SEED });
    expect(run).toEqual({ code: 0, stdout: 'seeded 1 tenant(s): tenant-1\n', stderr: '' });
  });

  // No NODE_ENV: loading the configuration would fail first and hide the seed's own error.
  it('rejects malformed JSON before it loads anything, without quoting the seed', async () => {
    const LOCKBOX_SEED = `[{"tenantId":"tenant-1","publicKey":"pk_live_1","secretKey":${SECRET_KEY}}]`;
    const run = await seed({ LOCKBOX_SEED });
    expect(run).toEqual({ code: 1, stdout: '', stderr: 'The seed is not valid JSON\n' });
  });

  it('rejects an entry without a secret key and prints only the message', async () => {
    const LOCKBOX_SEED = JSON.stringify([{ tenantId: 'tenant-1', publicKey: SECRET_KEY }]);
    const run = await seed({ LOCKBOX_SEED });
    expect(run).toEqual({
      code: 1,
      stdout: '',
      stderr: 'Invalid seed: entry 0 secretKey must be a non-empty string\n',
    });
  });
});
