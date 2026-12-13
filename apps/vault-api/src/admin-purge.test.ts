import { afterEach, describe, expect, it, vi } from 'vitest';
import { type AuditStore, InMemoryAuditStore } from './audit/store.js';
import type * as ConfigModule from './config.js';
import { InMemoryStore } from './store/memory.js';
import { FailingAuditStore } from './test-helpers.js';

const started = vi.hoisted((): { backends: unknown } => ({ backends: undefined }));

// admin.ts runs its command when it is imported. The configuration names a database, which
// the command insists on, and these stores stand in for it. Logging is on, as in a pod.
vi.mock('./config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ConfigModule>();
  const env = {
    NODE_ENV: 'development',
    LOCKBOX_ALLOW_LOCAL_KMS: 'true',
    LOCKBOX_KMS_SECRET: 'k'.repeat(48),
    LOCKBOX_SESSION_SECRET: 's'.repeat(48),
    DATABASE_URL: 'postgres://lockbox:not-a-real-password@db.example.test:5432/lockbox',
  };
  return { ...actual, loadConfig: () => actual.loadConfig(env) };
});
vi.mock('./backends.js', () => ({ createBackends: () => Promise.resolve(started.backends) }));

const argvBefore = process.argv;

afterEach(() => {
  process.argv = argvBefore;
  vi.restoreAllMocks();
  vi.resetModules();
});

type Line = Record<string, unknown>;

/** Runs `node dist/admin.js <args>` in this process over `rows`. */
async function admin(args: string[], rows: AuditStore) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => void stdout.push(String(line)));
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => void stderr.push(String(line)));
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    stderr.push(String(chunk).trimEnd());
    return true;
  });
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  started.backends = {
    store: new InMemoryStore(),
    audit: rows,
    dispose: () => Promise.resolve(),
  };
  process.argv = [argvBefore[0] ?? 'node', 'dist/admin.js', ...args];

  await import('./admin.js');
  await vi.waitFor(() => expect(exit).toHaveBeenCalled());

  const logged = stderr.flatMap((line) => {
    try {
      return [JSON.parse(line) as Line];
    } catch {
      return [];
    }
  });
  const named = (msg: string) => logged.filter((line) => line.msg === msg);
  return { code: exit.mock.calls[0]?.[0], stdout, stderr, named };
}

describe('the purge an operator runs', () => {
  it('logs its audit row on standard error and keeps standard output for the report', async () => {
    const rows = new InMemoryAuditStore();

    const { code, stdout, named } = await admin(['purge'], rows);

    expect(code).toBe(0);
    expect(stdout).toEqual(['{"command":"purge","tokens":0,"mandates":0,"cards":0,"audit":0}']);
    expect(rows.events.map((e) => e.event)).toEqual(['data_purged']);
    expect(named('audit_event')).toEqual([
      expect.objectContaining({
        level: 30,
        audit: true,
        event: 'data_purged',
        outcome: 'success',
        actor: 'system',
        reason: 'tokens=0,mandates=0,cards=0,audit=0',
      }),
    ]);
  });

  it('logs and counts an audit row that cannot be written, and fails', async () => {
    const { code, stdout, stderr, named } = await admin(['purge'], new FailingAuditStore());

    expect(code).toBe(1);
    expect(stdout).toEqual([]);
    expect(named('audit_write_failed')).toEqual([
      expect.objectContaining({ level: 50, event: 'data_purged', failures: 1, errorType: 'Error' }),
    ]);
    expect(stderr.at(-1)).toContain('Error: audit store unavailable');
  });
});
