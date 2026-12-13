import { once } from 'node:events';
import { type AddressInfo, createServer, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { type Backends, createBackends } from './backends.js';
import { loadConfig } from './config.js';

const PATIENCE_MS = 4000;
const SLOW_TEST_MS = 15_000;

type Reply = (command: string[], connection: number) => string | null;

interface FakeRedis {
  url: string;
  close: () => Promise<void>;
}

function readCommands(pending: string): { commands: string[][]; rest: string } {
  const commands: string[][] = [];
  let rest = pending;
  for (;;) {
    const header = /^\*(\d+)\r\n/.exec(rest);
    if (!header) return { commands, rest };
    let offset = header[0].length;
    const args: string[] = [];
    for (let i = 0; i < Number(header[1]); i++) {
      const size = /^\$(\d+)\r\n/.exec(rest.slice(offset));
      if (!size) return { commands, rest };
      const start = offset + size[0].length;
      const end = start + Number(size[1]);
      if (rest.length < end + 2) return { commands, rest };
      args.push(rest.slice(start, end));
      offset = end + 2;
    }
    commands.push(args);
    rest = rest.slice(offset);
  }
}

/** Completes the connection handshake, then answers each command as `reply` says; null stays silent. */
async function fakeRedis(reply: Reply): Promise<FakeRedis> {
  const sockets = new Set<Socket>();
  let connections = 0;
  const server = createServer((socket) => {
    const connection = ++connections;
    let pending = '';
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.on('data', (chunk) => {
      const read = readCommands(pending + chunk.toString('latin1'));
      pending = read.rest;
      for (const command of read.commands) {
        const name = command[0]?.toLowerCase();
        const answer =
          name === 'client'
            ? '+OK\r\n'
            : name === 'info'
              ? '$19\r\nredis_version:7.0.0\r\n'
              : reply(command, connection);
        if (answer !== null) socket.write(answer);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `redis://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

const silent: Reply = () => null;
const answering: Reply = (command) =>
  command[0]?.toLowerCase() === 'ping' ? '+PONG\r\n' : '+OK\r\n';

/** What became of `work` within the time a caller can reasonably wait. */
async function outcome<T>(work: Promise<T>): Promise<T | 'failed' | 'pending'> {
  let timer: NodeJS.Timeout | undefined;
  const pending = new Promise<'pending'>((resolve) => {
    timer = setTimeout(() => resolve('pending'), PATIENCE_MS);
  });
  try {
    return await Promise.race([work.catch(() => 'failed' as const), pending]);
  } finally {
    clearTimeout(timer);
  }
}

function configFor(redis: FakeRedis) {
  return loadConfig({
    NODE_ENV: 'test',
    LOCKBOX_VAULT_PROVIDER: 'envelope',
    LOCKBOX_KMS_KEY_ID: 'test',
    LOCKBOX_KMS_SECRET: 'test-secret',
    REDIS_URL: redis.url,
  });
}

describe('createBackends with a Redis that stops answering', () => {
  let redis: FakeRedis | undefined;
  let backends: Backends | undefined;

  async function connect(reply: Reply): Promise<Backends> {
    redis = await fakeRedis(reply);
    backends = await createBackends(configFor(redis));
    const client = backends.redis;
    client?.on('error', () => undefined);
    if (client && client.status !== 'ready') await once(client, 'ready');
    return backends;
  }

  afterEach(async () => {
    backends?.redis?.disconnect();
    await redis?.close();
    backends = undefined;
    redis = undefined;
  });

  it(
    'fails a command instead of waiting forever',
    async () => {
      const { redis: client } = await connect(silent);
      expect(await outcome(client!.get('key'))).toBe('failed');
    },
    SLOW_TEST_MS,
  );

  it(
    'reports the CVV store as not ready',
    async () => {
      const { cvv } = await connect(silent);
      expect(await outcome(cvv.ping())).toBe(false);
    },
    SLOW_TEST_MS,
  );

  it(
    'answers requests with an error while liveness stays up',
    async () => {
      const connected = await connect(silent);
      const { app } = await buildApp({
        config: configFor(redis!),
        store: connected.store,
        cvv: connected.cvv,
        revocations: connected.revocations,
        rateLimitRedis: connected.redis,
      });
      const status = (url: string) => app.inject({ method: 'GET', url }).then((r) => r.statusCode);
      expect(await outcome(status('/healthz'))).toBe(200);
      expect(await outcome(status('/readyz'))).toBe(500);
      await app.close();
    },
    SLOW_TEST_MS,
  );

  it(
    'drops a stalled connection and recovers on a new one',
    async () => {
      const { cvv } = await connect((command, connection) =>
        connection === 1 ? null : answering(command, connection),
      );
      expect(await outcome(cvv.ping())).toBe(false);
      expect(await outcome(cvv.ping())).toBe(true);
    },
    SLOW_TEST_MS,
  );

  it(
    'shuts down without waiting for an answer',
    async () => {
      const connected = await connect(silent);
      expect(await outcome(connected.dispose().then(() => 'closed'))).toBe('closed');
    },
    SLOW_TEST_MS,
  );
});
