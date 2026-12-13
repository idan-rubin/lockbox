import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type AuditStore, InMemoryAuditStore, LoggingAuditStore } from './audit/store.js';
import type * as ConfigModule from './config.js';
import type * as RetentionModule from './retention.js';
import { InMemoryStore } from './store/memory.js';
import { FailingAuditStore } from './test-helpers.js';

interface Started {
  backends: unknown;
  built: unknown;
  schedule: { run: () => Promise<unknown> } | undefined;
  /** What createBackends was handed for the errors of the cache client. */
  cacheErrors: { record: (err: unknown) => void } | undefined;
  /** An error the cache client reports while the backends are created. */
  earlyCacheError: unknown;
}

const started = vi.hoisted((): Started => ({
  backends: undefined,
  built: undefined,
  schedule: undefined,
  cacheErrors: undefined,
  earlyCacheError: undefined,
}));

// index.ts starts the server when it is imported. These stand in for what it would start, and
// keep the purge it schedules so that a test can run it.
vi.mock('./config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ConfigModule>();
  const env = {
    NODE_ENV: 'test',
    LOCKBOX_VAULT_PROVIDER: 'envelope',
    LOCKBOX_KMS_KEY_ID: 'test',
    LOCKBOX_KMS_SECRET: 'test-secret',
  };
  return { ...actual, loadConfig: () => actual.loadConfig(env) };
});
vi.mock('./backends.js', () => ({
  createBackends: (_config: unknown, cacheErrors?: { record: (err: unknown) => void }) => {
    started.cacheErrors = cacheErrors;
    if (started.earlyCacheError) cacheErrors?.record(started.earlyCacheError);
    return Promise.resolve(started.backends);
  },
  seedApiKeys: () => Promise.resolve(),
}));
vi.mock('./app.js', () => ({ buildApp: () => Promise.resolve(started.built) }));
vi.mock('./retention.js', async (importOriginal) => {
  const actual = await importOriginal<typeof RetentionModule>();
  return {
    ...actual,
    schedulePurge: (schedule: { run: () => Promise<unknown> }) => {
      started.schedule = schedule;
      return () => undefined;
    },
  };
});

const SIGNALS = ['SIGINT', 'SIGTERM'] as const;
const listenersBefore = SIGNALS.map((signal) => process.listeners(signal));

afterEach(() => {
  SIGNALS.forEach((signal, index) => {
    for (const listener of process.listeners(signal)) {
      if (!listenersBefore[index]?.includes(listener)) process.off(signal, listener);
    }
  });
  started.schedule = undefined;
  started.cacheErrors = undefined;
  started.earlyCacheError = undefined;
  vi.resetModules();
});

type Line = Record<string, unknown>;

/** Starts the server entry point over `rows` and returns the purge it scheduled. */
async function startOver(rows: AuditStore) {
  const lines: Line[] = [];
  const stream = { write: (line: string) => lines.push(JSON.parse(line) as Line) };
  const log = Fastify({ logger: { level: 'info', stream } }).log;
  const wrapper = new LoggingAuditStore(rows, log);
  const store = new InMemoryStore();
  started.backends = {
    store,
    audit: rows,
    dispose: () => Promise.resolve(),
  };
  started.built = {
    app: { log, listen: () => Promise.resolve(), close: () => Promise.resolve() },
    audit: wrapper,
  };
  await import('./index.js');
  await vi.waitFor(() => expect(started.schedule).toBeDefined());
  const run = started.schedule?.run ?? (() => Promise.reject(new Error('no purge scheduled')));
  const named = (msg: string) => lines.filter((line) => line.msg === msg);
  return { run, wrapper, named, store };
}

describe('the purge the server schedules', () => {
  it('retries pending admin events without blocking retention if delivery fails', async () => {
    let failing = true;
    const rows = new FailingAuditStore((event) => failing && event === 'tenant_status_changed');
    const { store, run, named } = await startOver(rows);
    const tenantId = 'tenant';
    await store.ensureTenant(tenantId, tenantId);
    const at = new Date();
    await store.applyAdminChange(
      { event: 'tenant_status_changed', tenantId, status: 'suspended' },
      at,
    );
    await run();
    expect(named('admin_audit_delivery_failed')).toHaveLength(1);
    expect(rows.events.map((row) => row.event)).toEqual(['data_purged']);
    failing = false;
    await run();
    await run();
    expect(rows.events.filter((row) => row.event === 'tenant_status_changed')).toMatchObject([
      { actor: 'admin-cli', tenantId, at, reason: 'status=suspended' },
    ]);
    expect(await store.pendingAdminAudits(tenantId)).toEqual([]);
  });

  it('writes its audit row through the app’s audit wrapper, which logs it', async () => {
    const rows = new InMemoryAuditStore();
    const { run, named } = await startOver(rows);

    await run();

    expect(rows.events.map((e) => e.event)).toEqual(['data_purged']);
    expect(named('audit_event')).toEqual([
      expect.objectContaining({
        audit: true,
        event: 'data_purged',
        outcome: 'success',
        actor: 'system',
        reason: 'tokens=0,mandates=0,cards=0,audit=0',
      }),
    ]);
    expect(named('audit_write_failed')).toEqual([]);
  });

  it('logs and counts an audit row that cannot be written', async () => {
    const { run, wrapper, named } = await startOver(new FailingAuditStore());

    await expect(run()).rejects.toThrow('audit store unavailable');

    expect(wrapper.failures).toBe(1);
    expect(named('audit_write_failed')).toEqual([
      expect.objectContaining({ level: 50, event: 'data_purged', failures: 1, errorType: 'Error' }),
    ]);
  });
});

describe('the errors of the cache client', () => {
  const refused = Object.assign(new Error('connect ECONNREFUSED 192.0.2.20:6379'), {
    errno: -111,
    code: 'ECONNREFUSED',
    syscall: 'connect',
    address: '192.0.2.20',
    port: 6379,
  });

  it('go to the app’s log, also one from before the app existed', async () => {
    started.earlyCacheError = refused;
    const { named } = await startOver(new InMemoryAuditStore());

    expect(named('redis_error')).toEqual([
      expect.objectContaining({ level: 40, errorType: 'Error', code: 'ECONNREFUSED' }),
    ]);
    expect(JSON.stringify(named('redis_error'))).not.toContain('192.0.2.20');
    // Ten seconds have not passed, so the next one writes no second line.
    started.cacheErrors?.record(refused);
    expect(named('redis_error')).toHaveLength(1);
  });
});
