import { once } from 'node:events';
import { createServer, type Server, type Socket } from 'node:net';
import { sql } from 'drizzle-orm';
import type { Sql } from 'postgres';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { databaseErrorCode } from '../errors.js';
import {
  createPostgres,
  type Database,
  type PostgresConnection,
  withMigrationConnection,
} from './client.js';

/** The database client under the query layer, which the database's type does not show. */
function clientOf(db: Database): Sql {
  return (db as Database & { $client: Sql }).$client;
}

/** What the client does with a notice, which the type of its options does not show. */
function noticeSetting(options: Sql['options']): unknown {
  return (options as { onnotice?: unknown }).onnotice;
}

/** One message of the server's protocol: its type, its length and its fields. */
function message(type: string, fields: string[]): Buffer {
  const body = Buffer.from([...fields, '', ''].join('\u0000'));
  const header = Buffer.alloc(5);
  header.write(type);
  header.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([header, body]);
}

/** What a server sends to turn a connection down, here for a database it does not have. */
function refusal(): Buffer {
  return message('E', ['SFATAL', 'VFATAL', 'C3D000', 'Mdatabase "lockbox" does not exist']);
}

/** What a server sends to remark on something, here on a relation that is already there. */
function notice(): Buffer {
  const text = 'Mrelation "__drizzle_migrations" already exists, skipping';
  return message('N', ['SNOTICE', 'VNOTICE', 'C42P07', text]);
}

/**
 * A server that accepts connections and keeps what it is sent. It never answers them, or
 * answers each one with `answer` and closes it.
 */
async function fakeServer(answer?: Buffer) {
  const received: Buffer[] = [];
  const sockets: Socket[] = [];
  const server: Server = createServer((socket) => {
    sockets.push(socket);
    socket.on('data', (chunk: Buffer) => {
      received.push(chunk);
      if (answer) socket.end(answer);
    });
    socket.on('error', () => undefined);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `postgres://lockbox:not-a-real-password@127.0.0.1:${port}/lockbox`,
    sent: () => Buffer.concat(received).toString('latin1'),
    connections: () => sockets.length,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      server.close();
      await once(server, 'close');
    },
  };
}

const NOWHERE = 'postgres://lockbox:not-a-real-password@127.0.0.1:1/lockbox';

/** How a statement failed, as the database's or the client's code for it. */
function failureCode(statement: PromiseLike<unknown>): Promise<string | undefined> {
  return Promise.resolve(statement).then(
    () => undefined,
    (err: unknown) => databaseErrorCode(err),
  );
}

describe('createPostgres', () => {
  let server: Awaited<ReturnType<typeof fakeServer>> | undefined;
  let conn: PostgresConnection | undefined;

  afterEach(async () => {
    // Do not wait for statements that the silent server will never answer.
    if (conn) await clientOf(conn.db).end({ timeout: 0 });
    await server?.close();
    conn = undefined;
    server = undefined;
  });

  it('gives up on a server that does not answer the connection attempt after 10 seconds', async () => {
    server = await fakeServer();
    conn = createPostgres(server.url);
    const started = Date.now();

    const failure = await conn.db.execute(sql`select 1`).then(
      () => undefined,
      (err: unknown) => err,
    );

    const seconds = (Date.now() - started) / 1000;
    expect(databaseErrorCode(failure)).toBe('CONNECT_TIMEOUT');
    expect(seconds).toBeGreaterThanOrEqual(9.5);
    expect(seconds).toBeLessThan(13);
    // The server is asked to stop any statement that runs longer than 15 seconds.
    expect(server.sent()).toContain('statement_timeout\u000015000\u0000');
  }, 20_000);

  it('keeps both deadlines when the address sets no deadline of its own', () => {
    conn = createPostgres(NOWHERE);
    const { options } = clientOf(conn.db);
    expect(options.connect_timeout).toBe(10);
    expect(options.connection).toMatchObject({ statement_timeout: 15_000 });
    expect(options.max).toBe(10);
  });
});

describe('withMigrationConnection', () => {
  let server: Awaited<ReturnType<typeof fakeServer>> | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it('asks the server for no statement deadline and a ten second wait for a lock', async () => {
    server = await fakeServer(refusal());

    const code = await failureCode(
      withMigrationConnection(server.url, (db) => db.execute(sql`select 1`)),
    );

    expect(code).toBe('3D000');
    // Zero switches the deadline off, also one that the role or the database sets by default.
    expect(server.sent()).toContain('statement_timeout\u00000\u0000');
    // A statement that cannot get its lock within ten seconds fails instead of waiting.
    expect(server.sent()).toContain('lock_timeout\u000010000\u0000');
  });

  it('uses one connection, with the connect timeout of the pool', async () => {
    const options = await withMigrationConnection(NOWHERE, (db) =>
      Promise.resolve(clientOf(db).options),
    );
    expect(options.max).toBe(1);
    expect(options.connect_timeout).toBe(10);
  });

  it('closes the connection as soon as the work is done', async () => {
    const used = await withMigrationConnection(NOWHERE, (db) => Promise.resolve(db));

    expect(await failureCode(used.execute(sql`select 1`))).toBe('CONNECTION_ENDED');
  });

  it('closes the connection when the work fails, and passes the failure on', async () => {
    server = await fakeServer(refusal());
    let used: Database | undefined;

    const code = await failureCode(
      withMigrationConnection(server.url, (db) => {
        used = db;
        return db.execute(sql`select 1`);
      }),
    );

    expect(code).toBe('3D000');
    expect(await failureCode(used!.execute(sql`select 1`))).toBe('CONNECTION_ENDED');
    expect(server.connections()).toBe(1);
  });
});

describe('a notice from the server', () => {
  let server: Awaited<ReturnType<typeof fakeServer>> | undefined;
  let conn: PostgresConnection | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (conn) await clientOf(conn.db).end({ timeout: 0 });
    await server?.close();
    conn = undefined;
    server = undefined;
  });

  it('is not printed by a connection of the pool', async () => {
    const printed = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    server = await fakeServer(Buffer.concat([notice(), refusal()]));
    conn = createPostgres(server.url);

    // The refusal after the notice shows that the client read both.
    expect(await failureCode(conn.db.execute(sql`select 1`))).toBe('3D000');

    expect(printed).not.toHaveBeenCalled();
    expect(noticeSetting(clientOf(conn.db).options)).toBe(false);
  });

  it('is not printed by the migration connection', async () => {
    const printed = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    server = await fakeServer(Buffer.concat([notice(), refusal()]));
    let options: Sql['options'] | undefined;

    const code = await failureCode(
      withMigrationConnection(server.url, (db) => {
        options = clientOf(db).options;
        return db.execute(sql`select 1`);
      }),
    );

    expect(code).toBe('3D000');
    expect(printed).not.toHaveBeenCalled();
    expect(options && noticeSetting(options)).toBe(false);
  });
});
