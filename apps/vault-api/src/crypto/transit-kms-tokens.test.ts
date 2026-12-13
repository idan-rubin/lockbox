import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TransitKms } from './transit-kms.js';

const LOGIN = 'POST /v1/auth/kubernetes/login';
const ENCRYPT = 'POST /v1/transit/encrypt/lockbox';
const DECRYPT = 'POST /v1/transit/decrypt/lockbox';
const DEK = Buffer.from('dek-bytes');
/** Every character from 0x21 to 0x7E. */
const VISIBLE = Array.from({ length: 0x7e - 0x21 + 1 }, (_, i) =>
  String.fromCharCode(0x21 + i),
).join('');

interface StubRequest {
  /** Method and path, for example `POST /v1/transit/encrypt/lockbox`. */
  call: string;
  token: string | undefined;
  body: unknown;
}

interface StubAnswer {
  status: number;
  /** Sent as JSON. */
  body?: unknown;
}

interface StubServer {
  url: string;
  requests: StubRequest[];
  close: () => Promise<void>;
}

async function stubServer(answer: (request: StubRequest) => StubAnswer): Promise<StubServer> {
  const requests: StubRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const token = req.headers['x-vault-token'];
      const request: StubRequest = {
        call: `${req.method ?? ''} ${req.url ?? ''}`,
        token: typeof token === 'string' ? token : undefined,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown,
      };
      requests.push(request);
      const { status, body } = answer(request);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function failureOf(call: Promise<unknown>): Promise<string> {
  return call.then(
    () => 'no failure',
    (err: unknown) => (err instanceof Error ? err.message : 'not an error'),
  );
}

describe('TransitKms with the tokens of a Kubernetes sign-in', () => {
  let dir: string;
  let jwtPath: string;
  let server: StubServer;
  /** The token the stub answers a sign-in with. */
  let issued: string;

  function kubernetesKms(): TransitKms {
    return new TransitKms({
      addr: server.url,
      keyName: 'lockbox',
      auth: { kind: 'kubernetes', role: 'lockbox', mount: 'kubernetes', jwtPath },
    });
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'lockbox-transit-tokens-'));
    jwtPath = join(dir, 'token');
    await writeFile(jwtPath, 'service-account-jwt\n');
    issued = 'signed-in-token';
    server = await stubServer(({ call }) =>
      call === LOGIN
        ? { status: 200, body: { auth: { client_token: issued, lease_duration: 100 } } }
        : { status: 200, body: { data: { ciphertext: 'vault:v1:abc' } } },
    );
  });

  afterEach(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  it.each([
    ['a line break', 'signed-in\ntoken'],
    ['a space', 'signed-in token'],
    ['a DEL', 'signed-in\x7ftoken'],
    ['a character outside ASCII', 'signéd-in-token'],
  ])('refuses a returned token that holds %s and sends it nowhere', async (_what, token) => {
    issued = token;
    // The whole message: nothing of the token is in it.
    expect(await failureOf(kubernetesKms().wrap(DEK))).toBe(
      'transit sign-in failed (unexpected response)',
    );
    expect(server.requests.map(({ call }) => call)).toEqual([LOGIN]);
  });

  it('uses a returned token of every visible ASCII character', async () => {
    issued = VISIBLE;
    await kubernetesKms().wrap(DEK);
    expect(server.requests.map(({ call, token }) => ({ call, token }))).toEqual([
      { call: LOGIN, token: undefined },
      { call: ENCRYPT, token: VISIBLE },
    ]);
  });

  it.each([
    ['two lines', 'line-one\nline-two\n'],
    ['a space', 'service account jwt\n'],
    ['a tab', 'service\taccount-jwt\n'],
    ['a character outside ASCII', 'servicé-account-jwt\n'],
    ['nothing', ''],
    ['line breaks only', '\n\n'],
  ])(
    'refuses a service account token file that holds %s and sends nothing',
    async (_what, content) => {
      await writeFile(jwtPath, content);
      // The whole message: nothing of the file is in it.
      expect(await failureOf(kubernetesKms().wrap(DEK))).toBe(
        'transit sign-in failed (unexpected service account token)',
      );
      expect(server.requests).toEqual([]);
    },
  );

  it('signs in with a service account token of every visible ASCII character', async () => {
    await writeFile(jwtPath, `${VISIBLE}\n`);
    await kubernetesKms().wrap(DEK);
    expect(server.requests[0]).toEqual({
      call: LOGIN,
      token: undefined,
      body: { role: 'lockbox', jwt: VISIBLE },
    });
  });
});

describe('TransitKms with a configured token that the key service refuses', () => {
  let server: StubServer;

  beforeEach(async () => {
    server = await stubServer(() => ({ status: 403, body: { errors: ['permission denied'] } }));
  });

  afterEach(async () => {
    await server.close();
  });

  function configured(): TransitKms {
    return new TransitKms({
      addr: server.url,
      keyName: 'lockbox',
      auth: { kind: 'token', token: 'tok' },
    });
  }

  it('asks once for an encrypt answered 403', async () => {
    expect(await failureOf(configured().wrap(DEK))).toBe('transit encrypt failed (403)');
    expect(server.requests.map(({ call, token }) => ({ call, token }))).toEqual([
      { call: ENCRYPT, token: 'tok' },
    ]);
  });

  it('asks once for a decrypt answered 403', async () => {
    expect(await failureOf(configured().unwrap(Buffer.from('vault:v1:abc')))).toBe(
      'transit decrypt failed (403)',
    );
    expect(server.requests.map(({ call, token }) => ({ call, token }))).toEqual([
      { call: DECRYPT, token: 'tok' },
    ]);
  });
});
