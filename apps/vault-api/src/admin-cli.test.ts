import { createHash } from 'node:crypto';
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
  '  list-card-reservations --tenant <uuid>',
  '  release-card-reservation --tenant <uuid> --card-id <uuid> --confirm-provider-clean',
].join('\n')}\n`;
const TENANT = '11111111-1111-4111-8111-111111111111';

function admin(args: string[], env: NodeJS.ProcessEnv = { NODE_ENV: 'test' }, stdin = '') {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = execFile(
      process.execPath,
      ['--import', 'tsx', 'src/admin.ts', ...args],
      { cwd: APP_DIR, env },
      (_err, stdout, stderr) => resolve({ code: child.exitCode, stdout, stderr }),
    );
    child.stdin?.end(stdin);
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

  it('rejects unsupported maintenance arguments before connecting or migrating', async () => {
    for (const args of [
      ['purge', '--dry-run'],
      ['rewrap-keys', '--tenant', TENANT],
      ['verify-keys', 'extra'],
      ['verify-keys-for-retirement', '--dry-run'],
    ]) {
      expect(await admin(args, {})).toEqual({ code: 2, stdout: '', stderr: USAGE });
    }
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

  it('checks the retirement target before opening the database, without echoing settings', async () => {
    const target = {
      NODE_ENV: 'test',
      LOCKBOX_SESSION_SECRET: 's'.repeat(48),
      DATABASE_URL: 'postgres://vault:private@127.0.0.1:1/target',
      LOCKBOX_KMS: 'transit',
      LOCKBOX_TRANSIT_ADDR: 'https://transit.example.test/',
      LOCKBOX_TRANSIT_TOKEN: 'fixture',
      LOCKBOX_TRANSIT_KEY_NAME: 'cards',
    };
    const digest = createHash('sha256')
      .update(
        [target.DATABASE_URL, target.LOCKBOX_TRANSIT_ADDR, target.LOCKBOX_TRANSIT_KEY_NAME].join(
          '\0',
        ),
      )
      .digest('hex');
    // Only a matching target reaches the database. Port 1 has no PostgreSQL server.
    const matched = await admin(['verify-keys-for-retirement'], target, digest);
    expect(matched.code).toBe(1);
    expect(matched.stderr).toContain('database error ECONNREFUSED');

    for (const change of [
      { DATABASE_URL: 'postgres://vault:private@127.0.0.1:1/old' },
      { LOCKBOX_TRANSIT_ADDR: 'https://other.example.test/' },
      { LOCKBOX_TRANSIT_KEY_NAME: 'other' },
      { LOCKBOX_KMS: 'local', LOCKBOX_ALLOW_LOCAL_KMS: 'true', LOCKBOX_KMS_SECRET: 'k'.repeat(48) },
    ]) {
      expect(await admin(['verify-keys-for-retirement'], { ...target, ...change }, digest)).toEqual(
        {
          code: 2,
          stdout: '',
          stderr: 'Key retirement requires the target database and Transit key in this pod\n',
        },
      );
    }
  });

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
