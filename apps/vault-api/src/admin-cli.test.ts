import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const APP_DIR = fileURLToPath(new URL('..', import.meta.url));
const USAGE = `${[
  'usage: node dist/admin.js <command>',
  '  verify-keys',
  '  rewrap-keys',
  '  purge',
  '  issue-key --tenant <uuid> [--name <text>] [--mode live|test] [--allow-cidr <cidr>]...',
  '  rotate-key --key-id <uuid> [--overlap-hours <n>]',
  '  list-keys --tenant <uuid>',
  '  revoke-key --key-id <uuid>',
  '  set-tenant-status --tenant <uuid> --status active|suspended',
].join('\n')}\n`;
const TENANT = '11111111-1111-4111-8111-111111111111';

function admin(args: string[], env: NodeJS.ProcessEnv = { NODE_ENV: 'test' }) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = execFile(
      process.execPath,
      ['--import', 'tsx', 'src/admin.ts', ...args],
      { cwd: APP_DIR, env },
      (_err, stdout, stderr) => resolve({ code: child.exitCode, stdout, stderr }),
    );
  });
}

describe('admin entry point', { timeout: 30_000 }, () => {
  it('rejects a command it does not know with the usage on standard error', async () => {
    expect(await admin(['verify-key'])).toEqual({ code: 2, stdout: '', stderr: USAGE });
    expect(await admin([])).toEqual({ code: 2, stdout: '', stderr: USAGE });
  });

  // No NODE_ENV: loading the configuration would fail, so the command is checked before it.
  it('rejects a command it does not know before it loads anything', async () => {
    expect(await admin(['verify-key'], {})).toEqual({ code: 2, stdout: '', stderr: USAGE });
  });

  it('refuses to check the empty store it would have without a database', async () => {
    for (const command of ['verify-keys', 'rewrap-keys', 'purge']) {
      expect(await admin([command])).toEqual({
        code: 2,
        stdout: '',
        stderr: `${command} has no database to check: DATABASE_URL is not set\n`,
      });
    }
  });

  // No NODE_ENV here either: a command line that is not usable ends before anything is loaded.
  it('rejects a key command whose arguments it cannot use before it loads anything', async () => {
    for (const args of [
      ['issue-key'],
      ['issue-key', '--tenant', 'tenant-a'],
      ['issue-key', '--tenant', TENANT, '--allow-cidr', '203.0.113.0/33'],
      ['rotate-key', '--key-id', TENANT, '--overlap-hours', 'soon'],
      ['set-tenant-status', '--tenant', TENANT, '--status', 'deleted'],
    ]) {
      expect(await admin(args, {})).toEqual({ code: 2, stdout: '', stderr: USAGE });
    }
  });

  it('refuses a key command without a database, where it would change a store nobody reads', async () => {
    const commands = [
      ['issue-key', '--tenant', TENANT],
      ['rotate-key', '--key-id', TENANT],
      ['list-keys', '--tenant', TENANT],
      ['revoke-key', '--key-id', TENANT],
      ['set-tenant-status', '--tenant', TENANT, '--status', 'suspended'],
    ];
    for (const args of commands) {
      expect(await admin(args)).toEqual({
        code: 2,
        stdout: '',
        stderr: `${args[0]} has no database to check: DATABASE_URL is not set\n`,
      });
    }
  });
});
