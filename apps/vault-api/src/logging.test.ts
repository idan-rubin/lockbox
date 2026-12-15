import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import Fastify from 'fastify';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';
import { createPostgres } from './db/client.js';
import * as schema from './db/schema.js';
import { isQueryError } from './errors.js';
import { buildLoggerOptions, createLogger, describeError, RedisErrorLog } from './logging.js';
import { PostgresStore } from './store/postgres.js';
import { cardRecord } from './store/test-cards.js';
import { makeClock } from './test-helpers.js';

const BOUND = {
  tenantId: 'not-a-uuid-tenant',
  userId: 'bound-user-value',
  cardholderName: 'Bound Cardholder',
  email: 'bound@example.com',
  billingZip: '94105-0042',
};

let failedQuery: unknown;

beforeAll(async () => {
  const db = drizzle(new PGlite(), { schema });
  await migrate(db, { migrationsFolder: 'drizzle' });
  // The tenant id is not a uuid, so the database refuses the statement.
  failedQuery = await db
    .insert(schema.cards)
    .values({ ...cardRecord({ id: randomUUID() }), ...BOUND })
    .then(
      () => undefined,
      (err: unknown) => err,
    );
  // The fixture must be the real thing: a failure that carries its statement and its values.
  expect(failedQuery).toBeInstanceOf(Error);
  const err = failedQuery as Error & { params?: unknown[] };
  expect(err.message).toContain(BOUND.email);
  expect(err.message.toLowerCase()).toContain('insert into');
  expect(err.params).toContain(BOUND.cardholderName);
});

interface LoggedLine {
  level: number;
  msg: string;
  err: Record<string, unknown>;
}

/** What a logger built from the app's own options writes for `err`. */
function logged(err: unknown): { line: string; entry: LoggedLine } {
  const lines: string[] = [];
  const options = buildLoggerOptions(loadConfig({ NODE_ENV: 'development' }));
  if (typeof options !== 'object') throw new Error('logging is off');
  const app = Fastify({ logger: { ...options, stream: { write: (l: string) => lines.push(l) } } });
  app.log.error({ err }, 'unhandled_error');
  expect(lines).toHaveLength(1);
  const line = lines[0] ?? '';
  return { line, entry: JSON.parse(line) as LoggedLine };
}

function expectNoQueryData(text: string): void {
  for (const value of Object.values(BOUND)) expect(text).not.toContain(value);
  expect(text.toLowerCase()).not.toContain('insert into');
  expect(text).not.toContain('"cards"');
  expect(text).not.toContain('params');
}

describe('log error serializer', () => {
  it('logs a failed query with its database code and without its statement or values', () => {
    const { line, entry } = logged(failedQuery);
    expectNoQueryData(line);
    expect(entry.err).toEqual({
      type: 'Error',
      code: '22P02',
      stack: expect.any(String) as string,
    });
    const frames = String(entry.err.stack).split('\n');
    expect(frames.length).toBeGreaterThan(0);
    for (const frame of frames) expect(frame).toMatch(/^\s+at /);
  });

  it('treats an error that wraps a failed query the same way', () => {
    const { line, entry } = logged(new Error('reveal failed', { cause: failedQuery }));
    expectNoQueryData(line);
    expect(entry.err).toMatchObject({ type: 'Error', code: '22P02' });
    expect(entry.err).not.toHaveProperty('message');
  });

  it('keeps the type, message and stack of any other error', () => {
    const { entry } = logged(new TypeError('vault unreachable'));
    expect(entry.err).toEqual({
      type: 'TypeError',
      message: 'vault unreachable',
      stack: expect.stringContaining('TypeError: vault unreachable\n') as string,
    });
  });

  it('keeps a message line that looks like a stack frame out of a failed query', () => {
    const err = Object.assign(new Error('Failed query: select 1\nparams: x\n    at bound-value'), {
      query: 'select 1',
      params: ['x\n    at bound-value'],
    });
    const { line, entry } = logged(err);
    expect(line).not.toContain('bound-value');
    expect(String(entry.err.stack)).toMatch(/^\s+at /);
  });

  it('logs a thrown value that is not an error by its kind', () => {
    expect(logged('stopped').entry.err).toEqual({ type: 'string', message: 'stopped', stack: '' });
    expect(logged({ detail: 'bound-value' }).entry.err).toEqual({
      type: 'object',
      message: '',
      stack: '',
    });
  });
});

describe('a connection that could not be made', () => {
  // Nothing listens on port 1.
  const NOWHERE = 'postgres://lockbox:not-a-real-password@127.0.0.1:1/lockbox';
  let inTransaction: unknown;
  let inStatement: unknown;

  beforeAll(async () => {
    const conn = createPostgres(NOWHERE);
    const store = new PostgresStore(conn.db);
    const failure = (work: Promise<unknown>) =>
      work.then(
        () => undefined,
        (err: unknown) => err,
      );
    inTransaction = await failure(store.setDefaultCard(randomUUID(), 'user-1', randomUUID()));
    inStatement = await failure(store.getCard(randomUUID(), 'user-1', randomUUID()));
    await conn.close();
    // The fixture must be the real thing: the client's own error, which names the address and
    // which the query layer did not wrap.
    expect(inTransaction).toBeInstanceOf(Error);
    expect((inTransaction as Error).message).toContain('127.0.0.1:1');
    expect(isQueryError(inTransaction)).toBe(false);
    expect(isQueryError(inStatement)).toBe(true);
  });

  it('logs one on the transaction path by its kind and code, as it logs one on a statement', () => {
    const { line, entry } = logged(inTransaction);
    expect(line).not.toContain('127.0.0.1');
    expect(line).not.toContain('connect ECONNREFUSED');
    expect(entry.err).toEqual({
      type: 'Error',
      code: 'ECONNREFUSED',
      stack: expect.any(String) as string,
    });
    const frames = String(entry.err.stack).split('\n');
    expect(frames.length).toBeGreaterThan(0);
    for (const frame of frames) expect(frame).toMatch(/^\s+at /);

    const statement = logged(inStatement);
    expect(statement.line).not.toContain('127.0.0.1');
    expect(statement.entry.err).toMatchObject({ type: 'Error', code: 'ECONNREFUSED' });
    expect(Object.keys(statement.entry.err).sort()).toEqual(Object.keys(entry.err).sort());
  });

  it('logs an error that wraps one the same way', () => {
    const { line, entry } = logged(new Error('card not updated', { cause: inTransaction }));
    expect(line).not.toContain('127.0.0.1');
    expect(entry.err).toMatchObject({ type: 'Error', code: 'ECONNREFUSED' });
    expect(entry.err).not.toHaveProperty('message');
  });

  it('is rendered at an entry point as its kind, its code and its stack frames', () => {
    const text = describeError(inTransaction);
    expect(text).not.toContain('127.0.0.1');
    const [first = '', ...frames] = text.split('\n');
    expect(first).toBe('Error: connection error ECONNREFUSED');
    expect(frames.length).toBeGreaterThan(0);
    for (const frame of frames) expect(frame).toMatch(/^\s+at /);
  });
});

describe('describeError', () => {
  it('renders a failed query as its kind, its database code and its stack frames', () => {
    const text = describeError(failedQuery);
    expectNoQueryData(text);
    const [first = '', ...frames] = text.split('\n');
    expect(first).toBe('Error: database error 22P02');
    expect(frames.length).toBeGreaterThan(0);
    for (const frame of frames) expect(frame).toMatch(/^\s+at /);
  });

  it('renders any other error as its stack, without its other fields', () => {
    const err = Object.assign(new TypeError('Invalid URL'), {
      code: 'ERR_INVALID_URL',
      input: 'postgres://lockbox:not-a-real-password@db.example.test:port/lockbox',
    });
    const text = describeError(err);
    expect(text).toBe(err.stack);
    expect(text).toContain('TypeError: Invalid URL');
    expect(text).not.toContain('not-a-real-password');
  });

  it('renders a thrown value that is not an error as text', () => {
    expect(describeError('stopped')).toBe('stopped');
    expect(describeError(undefined)).toBe('undefined');
    expect(describeError(503)).toBe('503');
    expect(describeError(null)).toBe('null');
    expect(describeError({ detail: 'bound-value' })).toBe('object');
    expect(describeError({ query: 'select 1', params: ['bound@example.com'] })).toBe(
      'object: database error',
    );
  });
});

describe('createLogger', () => {
  function capture(env: NodeJS.ProcessEnv) {
    const lines: string[] = [];
    const logger = createLogger(loadConfig(env), { write: (line: string) => lines.push(line) });
    return { logger, lines };
  }

  it('writes to the stream it is given, with the options of the server’s logger', () => {
    const { logger, lines } = capture({ NODE_ENV: 'development', LOG_LEVEL: 'warn' });
    logger.info('not at this level');
    logger.warn({ card_number: '4242424242424242' }, 'redacted');
    logger.error({ err: failedQuery }, 'unhandled_error');

    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({
      level: 40,
      msg: 'redacted',
      card_number: '[REDACTED]',
    });
    expectNoQueryData(lines[1] ?? '');
    expect(JSON.parse(lines[1] ?? '')).toMatchObject({ err: { type: 'Error', code: '22P02' } });
  });

  it('redacts card and metadata references in structured logs', () => {
    const { logger, lines } = capture({ NODE_ENV: 'development' });
    const refs = { vaultRef: 'pan-marker', metadataRef: 'metadata-marker' };
    logger.info({ ...refs, card: refs });
    const redacted = { vaultRef: '[REDACTED]', metadataRef: '[REDACTED]' };
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({ ...redacted, card: redacted });
  });

  it('redacts user IDs even in structured fields outside the audit logger', () => {
    const { logger, lines } = capture({ NODE_ENV: 'development' });
    logger.info({ userId: 'bound-marker', context: { presentedUserId: 'presented-marker' } });
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({
      userId: '[REDACTED]',
      context: { presentedUserId: '[REDACTED]' },
    });
  });

  it('writes plain JSON lines to the stream when pretty printing is on', () => {
    const { logger, lines } = capture({ NODE_ENV: 'development', LOG_PRETTY: 'true' });
    logger.info('a line');
    expect(lines.map((line) => (JSON.parse(line) as { msg: string }).msg)).toEqual(['a line']);
  });

  it('writes nothing under the test configuration, like the server’s logger', () => {
    const { logger, lines } = capture({ NODE_ENV: 'test' });
    logger.error('a line');
    expect(lines).toEqual([]);
  });
});

describe('RedisErrorLog', () => {
  const refused = Object.assign(new Error('connect ECONNREFUSED 192.0.2.20:6379'), {
    errno: -111,
    code: 'ECONNREFUSED',
    syscall: 'connect',
    address: '192.0.2.20',
    port: 6379,
  });

  function setup() {
    const lines: string[] = [];
    const logger = createLogger(loadConfig({ NODE_ENV: 'development' }), {
      write: (line: string) => lines.push(line),
    });
    const clock = makeClock();
    return { lines, logger, clock, log: new RedisErrorLog(clock.now) };
  }

  it('logs an error as a warning with its kind and code, and nothing else of it', () => {
    const { lines, logger, log } = setup();
    log.logTo(logger);
    log.record(refused);

    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('192.0.2.20');
    const entry = JSON.parse(lines[0] ?? '') as Record<string, unknown>;
    expect(entry).toMatchObject({
      level: 40,
      msg: 'redis_error',
      errorType: 'Error',
      code: 'ECONNREFUSED',
    });
    expect(Object.keys(entry).sort()).toEqual(
      ['code', 'errorType', 'hostname', 'level', 'msg', 'pid', 'time'].sort(),
    );
  });

  it('writes at most one line in ten seconds', () => {
    const { lines, logger, clock, log } = setup();
    log.logTo(logger);
    for (let i = 0; i < 3; i++) log.record(refused);
    expect(lines).toHaveLength(1);
    clock.advanceSeconds(9);
    log.record(refused);
    expect(lines).toHaveLength(1);
    clock.advanceSeconds(1);
    log.record(refused);
    log.record(refused);
    expect(lines).toHaveLength(2);
  });

  it('holds the latest error until it has a logger, and logs it then', () => {
    const { lines, logger, log } = setup();
    log.record(new TypeError('an earlier one'));
    log.record(refused);
    expect(lines).toEqual([]);

    log.logTo(logger);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({ errorType: 'Error', code: 'ECONNREFUSED' });
    log.record(refused);
    expect(lines).toHaveLength(1);
  });

  it('names an error reply of the cache by the word it starts with', () => {
    const { lines, logger, log } = setup();
    const reply = Object.assign(
      new Error('WRONGPASS invalid username-password pair or user is disabled.'),
      { name: 'ReplyError', command: { name: 'auth', args: ['not-the-password'] } },
    );
    log.logTo(logger);
    log.record(reply);

    expect(JSON.parse(lines[0] ?? '')).toMatchObject({
      errorType: 'ReplyError',
      code: 'WRONGPASS',
    });
    expect(lines.join('')).not.toContain('not-the-password');
    expect(lines.join('')).not.toContain('invalid username');
  });
});
