import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const APP_DIR = fileURLToPath(new URL('..', import.meta.url));

const ENV = {
  NODE_ENV: 'test',
  LOCKBOX_ALLOW_LOCAL_KMS: 'true',
  LOCKBOX_KMS_SECRET: 'k'.repeat(48),
  LOCKBOX_SESSION_SECRET: 's'.repeat(48),
  // Nothing listens on port 1, so the first statement cannot reach a database.
  DATABASE_URL: 'postgres://lockbox:not-a-real-password@127.0.0.1:1/lockbox',
};

const SEED = JSON.stringify([
  {
    tenantId: '11111111-1111-4111-8111-111111111111',
    publicKey: 'pk_live_1b2c3d4e5f60718293a4b5c6d7e8f901',
    secretKey: 'sk_live_fixture-9f3c1a7e-5b2d4086-9f3c',
  },
]);

function run(args: string[], env: NodeJS.ProcessEnv = ENV) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = execFile(
      process.execPath,
      ['--import', 'tsx', ...args],
      { cwd: APP_DIR, env },
      (_err, stdout, stderr) => resolve({ code: child.exitCode, stdout, stderr }),
    );
  });
}

describe('a database failure at an entry point', { timeout: 30_000 }, () => {
  it.each([
    { name: 'the server', args: ['src/index.ts'], env: ENV },
    { name: 'the seed command', args: ['src/seed.ts'], env: { ...ENV, LOCKBOX_SEED: SEED } },
    { name: 'an admin command', args: ['src/admin.ts', 'verify-keys'], env: ENV },
  ])('ends $name with the kind of failure and where it was raised', async ({ args, env }) => {
    const { code, stdout, stderr } = await run(args, env);
    expect(code).toBe(1);
    expect(stdout).toBe('');
    const [first, ...frames] = stderr.trimEnd().split('\n');
    expect(first).toBe('Error: database error ECONNREFUSED');
    expect(frames.length).toBeGreaterThan(0);
    for (const frame of frames) expect(frame).toMatch(/^\s+at /);
    // Neither the statement nor anything of the address the program was given.
    expect(stderr).not.toContain('CREATE SCHEMA');
    expect(stderr).not.toContain('params');
    expect(stderr).not.toContain('not-a-real-password');
    expect(stderr).not.toContain('127.0.0.1');
  });
});
