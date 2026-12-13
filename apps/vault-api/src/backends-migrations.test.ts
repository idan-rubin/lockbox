import { once } from 'node:events';
import { type AddressInfo, createServer, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createBackends } from './backends.js';
import { loadConfig } from './config.js';
import { databaseErrorCode } from './errors.js';

interface FakePostgres {
  url: string;
  /** Everything the connections sent, in the order it arrived. */
  sent: () => string;
  connections: () => number;
  close: () => Promise<void>;
}

/** A server that keeps what a connection sends and turns it down: it has no such database. */
async function refusingPostgres(): Promise<FakePostgres> {
  const fields = ['SFATAL', 'VFATAL', 'C3D000', 'Mdatabase "lockbox" does not exist', '', ''];
  const body = Buffer.from(fields.join('\u0000'));
  const header = Buffer.alloc(5);
  header.write('E');
  header.writeInt32BE(body.length + 4, 1);
  const refusal = Buffer.concat([header, body]);

  const received: Buffer[] = [];
  const sockets: Socket[] = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.on('error', () => undefined);
    socket.on('data', (chunk: Buffer) => {
      received.push(chunk);
      socket.end(refusal);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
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

function configFor(postgres: FakePostgres) {
  return loadConfig({
    NODE_ENV: 'test',
    LOCKBOX_ALLOW_LOCAL_KMS: 'true',
    LOCKBOX_KMS_SECRET: 'k'.repeat(48),
    LOCKBOX_SESSION_SECRET: 's'.repeat(48),
    DATABASE_URL: postgres.url,
  });
}

describe('createBackends with a database', () => {
  let postgres: FakePostgres | undefined;

  afterEach(async () => {
    await postgres?.close();
    postgres = undefined;
  });

  it('runs the migrations on a connection that has no statement deadline and a limit on its wait for a lock', async () => {
    postgres = await refusingPostgres();

    const failure = await createBackends(configFor(postgres)).then(
      (backends) => backends.dispose(),
      (err: unknown) => err,
    );

    // The migrator is the first to reach the server, and a start without it does not go on.
    expect(databaseErrorCode(failure)).toBe('3D000');
    expect(postgres.connections()).toBe(1);
    expect(postgres.sent()).toContain('statement_timeout\u00000\u0000');
    expect(postgres.sent()).not.toContain('statement_timeout\u000015000\u0000');
    expect(postgres.sent()).toContain('lock_timeout\u000010000\u0000');
  });
});
