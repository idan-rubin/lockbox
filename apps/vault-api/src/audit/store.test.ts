import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import type { Database } from '../db/client.js';
import * as schema from '../db/schema.js';
import { PostgresAuditStore } from './postgres.js';
import {
  type AuditRecord,
  type AuditStore,
  InMemoryAuditStore,
  LoggingAuditStore,
  recordBestEffort,
} from './store.js';

async function pgAudit(): Promise<AuditStore> {
  const db = drizzle(new PGlite(), { schema });
  await migrate(db, { migrationsFolder: 'drizzle' });
  return new PostgresAuditStore(db as unknown as Database);
}

const TENANT_A = randomUUID();
const TENANT_B = randomUUID();
const NOON = new Date('2030-01-02T12:00:00.000Z');

function minutesAfterNoon(minutes: number): Date {
  return new Date(NOON.getTime() + minutes * 60_000);
}

function auditRecord(overrides: Partial<AuditRecord> = {}): AuditRecord {
  return {
    tenantId: TENANT_A,
    userId: 'user-1',
    mandateId: null,
    cardId: null,
    event: 'reveal_succeeded',
    outcome: 'success',
    at: NOON,
    ...overrides,
  };
}

const impls: Array<[string, () => Promise<AuditStore>]> = [
  ['InMemoryAuditStore', () => Promise.resolve(new InMemoryAuditStore())],
  ['PostgresAuditStore', pgAudit],
];

describe.each(impls)('AuditStore conformance: %s', (_name, make) => {
  it('records an event that has no tenant and no bound user', async () => {
    const store = await make();
    await expect(
      store.record(
        auditRecord({
          tenantId: null,
          userId: null,
          presentedUserId: null,
          actor: null,
          event: 'auth_failed',
          outcome: 'failure',
          reason: 'invalid_api_key',
        }),
      ),
    ).resolves.toBeUndefined();
  });

  it('counts one tenant’s rows of one event from a point in time onwards', async () => {
    const store = await make();
    await store.record(auditRecord({ at: minutesAfterNoon(-1) }));
    await store.record(auditRecord({ at: NOON }));
    await store.record(auditRecord({ at: minutesAfterNoon(1) }));
    await store.record(auditRecord({ at: minutesAfterNoon(2), event: 'reveal_failed' }));
    await store.record(auditRecord({ at: minutesAfterNoon(3), tenantId: TENANT_B }));
    await store.record(auditRecord({ at: minutesAfterNoon(4), tenantId: null, userId: null }));

    expect(await store.countSince(TENANT_A, 'reveal_succeeded', NOON)).toBe(2);
    expect(await store.countSince(TENANT_A, 'reveal_failed', NOON)).toBe(1);
    expect(await store.countSince(TENANT_B, 'reveal_succeeded', NOON)).toBe(1);
    expect(await store.countSince(TENANT_B, 'reveal_succeeded', minutesAfterNoon(4))).toBe(0);
  });

  it('purges only the rows older than the cutoff and reports how many', async () => {
    const store = await make();
    await store.record(auditRecord({ at: minutesAfterNoon(-2) }));
    await store.record(auditRecord({ at: minutesAfterNoon(-1), tenantId: null, userId: null }));
    await store.record(auditRecord({ at: NOON }));
    await store.record(auditRecord({ at: minutesAfterNoon(1) }));

    expect(await store.purgeBefore(NOON, 10)).toBe(2);
    expect(await store.countSince(TENANT_A, 'reveal_succeeded', minutesAfterNoon(-10))).toBe(2);
    expect(await store.purgeBefore(NOON, 10)).toBe(0);
  });

  it('purges no more rows than the limit in one call, the oldest first', async () => {
    const store = await make();
    for (const minutes of [-1, -3, -2, 5]) {
      await store.record(auditRecord({ at: minutesAfterNoon(minutes) }));
    }

    expect(await store.purgeBefore(NOON, 2)).toBe(2);
    // The row from one minute before noon is the youngest of the three and is still there.
    expect(await store.countSince(TENANT_A, 'reveal_succeeded', minutesAfterNoon(-3))).toBe(2);
    expect(await store.countSince(TENANT_A, 'reveal_succeeded', minutesAfterNoon(-1))).toBe(2);
    expect(await store.purgeBefore(NOON, 2)).toBe(1);
    expect(await store.countSince(TENANT_A, 'reveal_succeeded', minutesAfterNoon(-3))).toBe(1);
  });
});

describe('PostgresAuditStore columns', () => {
  it('stores the bound user, actor and reason without an unverified user ID', async () => {
    const db = drizzle(new PGlite(), { schema });
    await migrate(db, { migrationsFolder: 'drizzle' });
    const store = new PostgresAuditStore(db as unknown as Database);
    await store.record(
      auditRecord({
        userId: 'bound-user',
        presentedUserId: null,
        actor: 'session',
        event: 'reveal_failed',
        outcome: 'failure',
        reason: 'reveal_token_invalid',
      }),
    );
    const rows = await db.select().from(schema.revealEvents);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tenantId: TENANT_A,
      userId: 'bound-user',
      presentedUserId: null,
      actor: 'session',
      reason: 'reveal_token_invalid',
      createdAt: NOON,
    });
  });
});

interface LogLine {
  level: number;
  msg: string;
  [key: string]: unknown;
}

function captureLogger() {
  const lines: LogLine[] = [];
  const app = Fastify({
    logger: {
      level: 'info',
      stream: { write: (line: string) => lines.push(JSON.parse(line) as LogLine) },
    },
  });
  return { logger: app.log, lines };
}

/** A database failure as the query layer throws it: the statement and its values are in the message. */
function failedQuery(): Error {
  const cause = Object.assign(
    new Error('invalid input syntax for type uuid: "user-secret-value"'),
    {
      severity: 'ERROR',
      code: '22P02',
    },
  );
  return Object.assign(
    new Error('Failed query: insert into reveal_events values ($1)\nparams: user-secret-value', {
      cause,
    }),
    { query: 'insert into reveal_events values ($1)', params: ['user-secret-value'] },
  );
}

class FailingAuditStore extends InMemoryAuditStore {
  constructor(private readonly failure: Error) {
    super();
  }

  override record(): Promise<void> {
    return Promise.reject(this.failure);
  }
}

describe('LoggingAuditStore', () => {
  it('keeps verified user IDs in the audit store and omits them from the log', async () => {
    const { logger, lines } = captureLogger();
    const inner = new InMemoryAuditStore();
    const store = new LoggingAuditStore(inner, logger);
    await store.record(
      auditRecord({
        event: 'card_saved',
        cardId: 'card-1',
        presentedUserId: 'user-1',
        actor: 'session',
      }),
    );

    expect(inner.events).toHaveLength(1);
    expect(inner.events[0]).toMatchObject({ userId: 'user-1', presentedUserId: 'user-1' });
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toHaveProperty('userId');
    expect(lines[0]).not.toHaveProperty('presentedUserId');
    expect(lines[0]).toMatchObject({
      level: 30,
      msg: 'audit_event',
      audit: true,
      event: 'card_saved',
      outcome: 'success',
      tenantId: TENANT_A,
      actor: 'session',
      cardId: 'card-1',
    });
    expect(store.failures).toBe(0);
  });

  it('counts a failed write, logs it without the error message or the record, and rethrows', async () => {
    const { logger, lines } = captureLogger();
    const failure = failedQuery();
    const store = new LoggingAuditStore(new FailingAuditStore(failure), logger);
    const record = auditRecord({ userId: 'user-secret-value', requesterIp: '203.0.113.7' });

    await expect(store.record(record)).rejects.toBe(failure);
    await expect(store.record(record)).rejects.toBe(failure);

    expect(store.failures).toBe(2);
    const failed = lines.filter((line) => line.msg === 'audit_write_failed');
    expect(
      failed.map(({ level: _level, time: _time, pid: _pid, hostname: _host, ...rest }) => rest),
    ).toEqual([
      {
        msg: 'audit_write_failed',
        event: 'reveal_succeeded',
        failures: 1,
        errorType: 'Error',
        code: '22P02',
      },
      {
        msg: 'audit_write_failed',
        event: 'reveal_succeeded',
        failures: 2,
        errorType: 'Error',
        code: '22P02',
      },
    ]);
    expect(failed.every((line) => line.level === 50)).toBe(true);
    const errorLines = JSON.stringify(failed);
    expect(errorLines).not.toContain('user-secret-value');
    expect(errorLines).not.toContain('insert into');
    expect(errorLines).not.toContain('203.0.113.7');
  });

  it('leaves the database code out when the failure has none', async () => {
    const { logger, lines } = captureLogger();
    const store = new LoggingAuditStore(new FailingAuditStore(new TypeError('boom')), logger);
    await expect(store.record(auditRecord())).rejects.toThrow('boom');
    const failed = lines.find((line) => line.msg === 'audit_write_failed');
    expect(failed).toMatchObject({
      event: 'reveal_succeeded',
      failures: 1,
      errorType: 'TypeError',
    });
    expect(failed).not.toHaveProperty('code');
    expect(JSON.stringify(failed)).not.toContain('boom');
  });

  it('answers counts and purges from the store it wraps', async () => {
    const { logger } = captureLogger();
    const inner = new InMemoryAuditStore();
    const store = new LoggingAuditStore(inner, logger);
    await store.record(auditRecord({ at: minutesAfterNoon(-1) }));
    await store.record(auditRecord({ at: minutesAfterNoon(1) }));

    expect(await store.countSince(TENANT_A, 'reveal_succeeded', NOON)).toBe(1);
    expect(await store.purgeBefore(NOON, 10)).toBe(1);
    expect(inner.events).toHaveLength(1);
  });
});

describe('AuditRecord', () => {
  it('describes `actor` with the values the column is documented with', () => {
    const actorComment = (file: string) => {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8');
      return /^\s*(\/\*\* Who acted: .* \*\/)\n\s*actor\b/m.exec(source)?.[1];
    };
    const values = "'key:<api key id>', 'session:<session id>', 'admin-cli' or 'system'";
    expect(actorComment('../db/schema.ts')).toBe(`/** Who acted: ${values}. */`);
    expect(actorComment('./store.ts')).toBe(actorComment('../db/schema.ts'));
  });
});

describe('recordBestEffort', () => {
  it('resolves when the write fails, leaving the failure to the logging store', async () => {
    const { logger } = captureLogger();
    const store = new LoggingAuditStore(new FailingAuditStore(new Error('down')), logger);
    await expect(recordBestEffort(store, auditRecord())).resolves.toBeUndefined();
    expect(store.failures).toBe(1);
  });
});
