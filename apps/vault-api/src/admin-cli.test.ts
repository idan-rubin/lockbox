import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const APP_DIR = fileURLToPath(new URL('..', import.meta.url));
const USAGE = 'usage: node dist/admin.js <verify-keys|rewrap-keys>\n';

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
    for (const command of ['verify-keys', 'rewrap-keys']) {
      expect(await admin([command])).toEqual({
        code: 2,
        stdout: '',
        stderr: `${command} has no database to check: DATABASE_URL is not set\n`,
      });
    }
  });
});
