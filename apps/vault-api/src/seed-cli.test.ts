import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const APP_DIR = fileURLToPath(new URL('..', import.meta.url));
const SECRET_KEY = 'sk_live_fixture-9f3c1a7e-5b2d4086-9f3c';
const PUBLIC_KEY = 'pk_live_1b2c3d4e5f60718293a4b5c6d7e8f901';
const OTHER_PUBLIC_KEY = 'pk_live_0a1b2c3d4e5f60718293a4b5c6d7e8f9';
const TENANT = '11111111-1111-4111-8111-111111111111';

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
      { tenantId: TENANT, publicKey: PUBLIC_KEY, secretKey: SECRET_KEY },
    ]);
    const run = await seed({ NODE_ENV: 'test', LOCKBOX_SEED });
    expect(run).toEqual({ code: 0, stdout: `seeded 1 tenant(s): ${TENANT}\n`, stderr: '' });
  });

  it('ends with exit code 1 and names the tenant whose key is stored for another tenant', async () => {
    const other = '22222222-2222-4222-8222-222222222222';
    const LOCKBOX_SEED = JSON.stringify([
      { tenantId: TENANT, publicKey: PUBLIC_KEY, secretKey: SECRET_KEY },
      { tenantId: other, publicKey: OTHER_PUBLIC_KEY, secretKey: SECRET_KEY },
    ]);
    const run = await seed({ NODE_ENV: 'test', LOCKBOX_SEED });
    expect(run).toEqual({
      code: 1,
      stdout: `seeded 1 tenant(s): ${TENANT}\n`,
      stderr:
        `tenant ${other}: the secret key is already stored for another tenant; ` +
        'the seed stored nothing for it\n',
    });
  });

  it('ends with exit code 1 and calls no tenant seeded when one key is given as both kinds', async () => {
    const LOCKBOX_SEED = JSON.stringify([
      { tenantId: TENANT, publicKey: SECRET_KEY, secretKey: SECRET_KEY },
    ]);
    const run = await seed({ NODE_ENV: 'test', LOCKBOX_SEED });
    expect(run).toEqual({
      code: 1,
      stdout: '',
      stderr:
        `tenant ${TENANT}: the secret key is already stored as another kind of key; ` +
        'the seed stored nothing for it\n',
    });
  });

  // No NODE_ENV: loading the configuration would fail first and hide the seed's own error.
  it('rejects malformed JSON before it loads anything, without quoting the seed', async () => {
    const LOCKBOX_SEED = `[{"tenantId":"${TENANT}","publicKey":"${PUBLIC_KEY}","secretKey":${SECRET_KEY}}]`;
    const run = await seed({ LOCKBOX_SEED });
    expect(run).toEqual({ code: 1, stdout: '', stderr: 'The seed is not valid JSON\n' });
  });

  it('rejects an entry without a secret key and prints only the message', async () => {
    const LOCKBOX_SEED = JSON.stringify([{ tenantId: TENANT, publicKey: SECRET_KEY }]);
    const run = await seed({ LOCKBOX_SEED });
    expect(run).toEqual({
      code: 1,
      stdout: '',
      stderr: 'Invalid seed: entry 0 secretKey must be a string of at least 32 characters\n',
    });
  });

  it('rejects a tenant id that is not a UUID and a key that is too short, naming no value', async () => {
    const LOCKBOX_SEED = JSON.stringify([
      { tenantId: 'tenant-1', publicKey: PUBLIC_KEY, secretKey: 'sk_live_9f3c1a7e5b2d4086' },
    ]);
    const run = await seed({ NODE_ENV: 'test', LOCKBOX_SEED });
    expect(run).toEqual({
      code: 1,
      stdout: '',
      stderr:
        'Invalid seed: entry 0 tenantId must be a UUID; ' +
        'entry 0 secretKey must be a string of at least 32 characters\n',
    });
  });
});
