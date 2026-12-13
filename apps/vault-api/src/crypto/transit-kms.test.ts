import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeClock, type TestClock } from '../test-helpers.js';
import { TransitKms } from './transit-kms.js';

const kms = new TransitKms({
  addr: 'https://vault.test',
  keyName: 'lockbox',
  auth: { kind: 'token', token: 'tok' },
});

let calls: string[] = [];

function mockFetch(handler: (url: string) => unknown): void {
  calls = [];
  const impl = (url: string | URL | Request): Promise<Response> => {
    const u = String(url instanceof Request ? url.url : url);
    calls.push(u);
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(handler(u)),
    } as unknown as Response);
  };
  vi.stubGlobal('fetch', vi.fn(impl));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('TransitKms', () => {
  it('wraps a data key via transit encrypt', async () => {
    mockFetch(() => ({ data: { ciphertext: 'vault:v1:abc' } }));
    const wrapped = await kms.wrap(Buffer.from('dek-bytes'));
    expect(wrapped.toString('utf8')).toBe('vault:v1:abc');
    expect(calls[0]).toBe('https://vault.test/v1/transit/encrypt/lockbox');
  });

  it('round-trips wrap then unwrap', async () => {
    const dek = Buffer.from('0123456789abcdef');
    mockFetch((u) =>
      u.includes('/encrypt/')
        ? { data: { ciphertext: 'vault:v1:xyz' } }
        : { data: { plaintext: dek.toString('base64') } },
    );
    const wrapped = await kms.wrap(dek);
    expect(wrapped.toString('utf8')).toBe('vault:v1:xyz');
    const unwrapped = await kms.unwrap(wrapped);
    expect(unwrapped.equals(dek)).toBe(true);
  });

  it('throws on a transit error', async () => {
    const impl = (): Promise<Response> =>
      Promise.resolve({
        ok: false,
        status: 503,
        json: () => Promise.resolve({}),
      } as unknown as Response);
    vi.stubGlobal('fetch', vi.fn(impl));
    await expect(kms.wrap(Buffer.from('x'))).rejects.toThrow();
  });
});

interface StubRequest {
  /** Method and path, for example `POST /v1/transit/encrypt/lockbox`. */
  call: string;
  token: string | undefined;
  body: unknown;
}

interface StubAnswer {
  status: number;
  location?: string;
  /** Sent as JSON. */
  body?: unknown;
  /** Sent as it is, in place of `body`. */
  text?: string;
}

interface StubServer {
  url: string;
  requests: StubRequest[];
  close: () => Promise<void>;
}

/** Answers each request as `answer` says, once the promise it returns (if any) settles. */
async function stubServer(
  answer: (request: StubRequest) => StubAnswer | Promise<StubAnswer>,
): Promise<StubServer> {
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
      void Promise.resolve(answer(request)).then(({ status, location, body, text }) => {
        res.writeHead(status, location ? { location } : { 'content-type': 'application/json' });
        res.end(text ?? (body === undefined ? undefined : JSON.stringify(body)));
      });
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

describe('TransitKms when the key service answers with a redirect', () => {
  let target: StubServer;
  let redirecting: StubServer;
  let redirected: TransitKms;

  beforeEach(async () => {
    target = await stubServer(() => ({
      status: 200,
      body: { data: { ciphertext: 'vault:v1:abc', plaintext: 'ZGVr' } },
    }));
    redirecting = await stubServer(({ call }) => ({
      status: 307,
      location: `${target.url}${call.slice(call.indexOf('/'))}`,
    }));
    redirected = new TransitKms({
      addr: redirecting.url,
      keyName: 'lockbox',
      auth: { kind: 'token', token: 'tok' },
    });
  });

  afterEach(async () => {
    await redirecting.close();
    await target.close();
  });

  it('rejects an encrypt call and sends nothing to the redirect target', async () => {
    await expect(redirected.wrap(Buffer.from('dek-bytes'))).rejects.toThrow();
    expect(redirecting.requests.map(({ call }) => call)).toEqual([
      'POST /v1/transit/encrypt/lockbox',
    ]);
    expect(target.requests).toEqual([]);
  });

  it('rejects a decrypt call and sends nothing to the redirect target', async () => {
    await expect(redirected.unwrap(Buffer.from('vault:v1:abc'))).rejects.toThrow();
    expect(redirecting.requests.map(({ call }) => call)).toEqual([
      'POST /v1/transit/decrypt/lockbox',
    ]);
    expect(target.requests).toEqual([]);
  });
});

const LOGIN = 'POST /v1/auth/kubernetes/login';
const ENCRYPT = 'POST /v1/transit/encrypt/lockbox';
const DECRYPT = 'POST /v1/transit/decrypt/lockbox';
const DEK = Buffer.from('dek-bytes');
const WRAPPED = Buffer.from('vault:v1:abc');

function transitAnswer({ call }: StubRequest): StubAnswer {
  return call === ENCRYPT
    ? { status: 200, body: { data: { ciphertext: WRAPPED.toString('utf8') } } }
    : { status: 200, body: { data: { plaintext: DEK.toString('base64') } } };
}

describe('TransitKms with a configured token', () => {
  let server: StubServer;

  beforeEach(async () => {
    server = await stubServer(transitAnswer);
  });

  afterEach(async () => {
    await server.close();
  });

  it('sends the token on encrypt and decrypt', async () => {
    const configured = new TransitKms({
      addr: server.url,
      keyName: 'lockbox',
      auth: { kind: 'token', token: 'tok' },
    });
    expect((await configured.wrap(DEK)).equals(WRAPPED)).toBe(true);
    expect((await configured.unwrap(WRAPPED)).equals(DEK)).toBe(true);
    expect(server.requests.map(({ call, token }) => ({ call, token }))).toEqual([
      { call: ENCRYPT, token: 'tok' },
      { call: DECRYPT, token: 'tok' },
    ]);
  });
});

describe('TransitKms with Kubernetes sign-in', () => {
  const LEASE_SECONDS = 100;
  let dir: string;
  let jwtPath: string;
  let clock: TestClock;
  let server: StubServer;
  /** What the stub answers to a sign-in; a test replaces it to make sign-in fail. */
  let signIn: (signIns: number) => StubAnswer;
  /** Tokens the stub answers 403 to on encrypt and decrypt. */
  let refused: Set<string>;
  /** Holds back the stub's answer to a request until the promise it returns settles. */
  let hold: (request: StubRequest) => Promise<void> | undefined;

  function kubernetesKms(mount = 'kubernetes'): TransitKms {
    return new TransitKms(
      {
        addr: server.url,
        keyName: 'lockbox',
        auth: { kind: 'kubernetes', role: 'lockbox', mount, jwtPath },
      },
      clock.now,
    );
  }

  function signIns(): StubRequest[] {
    return server.requests.filter(({ call }) => call.endsWith('/login'));
  }

  function transitCalls(): Pick<StubRequest, 'call' | 'token'>[] {
    return server.requests
      .filter(({ call }) => !call.endsWith('/login'))
      .map(({ call, token }) => ({ call, token }));
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'lockbox-transit-'));
    jwtPath = join(dir, 'token');
    await writeFile(jwtPath, 'jwt-1');
    clock = makeClock();
    signIn = (count) => ({
      status: 200,
      body: { auth: { client_token: `token-${count}`, lease_duration: LEASE_SECONDS } },
    });
    refused = new Set();
    hold = () => undefined;
    server = await stubServer(async (request) => {
      await hold(request);
      if (request.call.endsWith('/login')) return signIn(signIns().length);
      if (request.token !== undefined && refused.has(request.token)) return { status: 403 };
      return transitAnswer(request);
    });
  });

  afterEach(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('signs in with the role and the JWT from the file, then uses the returned token', async () => {
    const k8s = kubernetesKms();
    expect((await k8s.wrap(DEK)).equals(WRAPPED)).toBe(true);
    expect((await k8s.unwrap(WRAPPED)).equals(DEK)).toBe(true);
    expect(server.requests[0]).toEqual({
      call: LOGIN,
      token: undefined,
      body: { role: 'lockbox', jwt: 'jwt-1' },
    });
    expect(transitCalls()).toEqual([
      { call: ENCRYPT, token: 'token-1' },
      { call: DECRYPT, token: 'token-1' },
    ]);
  });

  it('sends the JWT without the line break its file ends with', async () => {
    await writeFile(jwtPath, 'jwt-1\n');
    await kubernetesKms().wrap(DEK);
    expect(signIns().map(({ body }) => body)).toEqual([{ role: 'lockbox', jwt: 'jwt-1' }]);
  });

  it('signs in at the configured mount', async () => {
    await kubernetesKms('clusters/prod').wrap(DEK);
    expect(signIns().map(({ call }) => call)).toEqual(['POST /v1/auth/clusters/prod/login']);
  });

  it('reuses the token within the lease', async () => {
    const k8s = kubernetesKms();
    await k8s.wrap(DEK);
    await k8s.unwrap(WRAPPED);
    await k8s.wrap(DEK);
    expect(signIns()).toHaveLength(1);
    expect(transitCalls().map(({ token }) => token)).toEqual(['token-1', 'token-1', 'token-1']);
  });

  it('signs in again once 80 percent of the lease has passed', async () => {
    const k8s = kubernetesKms();
    await k8s.wrap(DEK);
    clock.advanceSeconds(LEASE_SECONDS * 0.8 - 1);
    await k8s.wrap(DEK);
    expect(signIns()).toHaveLength(1);
    clock.advanceSeconds(1);
    await k8s.wrap(DEK);
    expect(signIns()).toHaveLength(2);
    expect(transitCalls().map(({ token }) => token)).toEqual(['token-1', 'token-1', 'token-2']);
  });

  it('counts the lease from before the sign-in was sent', async () => {
    const answer = signIn;
    signIn = (count) => {
      clock.advanceSeconds(10);
      return answer(count);
    };
    const k8s = kubernetesKms();
    await k8s.wrap(DEK);
    clock.advanceSeconds(LEASE_SECONDS * 0.8 - 11);
    await k8s.wrap(DEK);
    expect(signIns()).toHaveLength(1);
    clock.advanceSeconds(1);
    await k8s.wrap(DEK);
    expect(signIns()).toHaveLength(2);
  });

  it('keeps a token whose lease is 0, which does not expire', async () => {
    signIn = () => ({
      status: 200,
      body: { auth: { client_token: 'token-1', lease_duration: 0 } },
    });
    const k8s = kubernetesKms();
    await k8s.wrap(DEK);
    clock.advanceMinutes(60 * 24 * 365);
    await k8s.wrap(DEK);
    expect(signIns()).toHaveLength(1);
    expect(transitCalls().map(({ token }) => token)).toEqual(['token-1', 'token-1']);
  });

  it('reads the JWT file again at every sign-in', async () => {
    const k8s = kubernetesKms();
    await k8s.wrap(DEK);
    await writeFile(jwtPath, 'jwt-2');
    clock.advanceSeconds(LEASE_SECONDS);
    await k8s.wrap(DEK);
    expect(signIns().map(({ body }) => body)).toEqual([
      { role: 'lockbox', jwt: 'jwt-1' },
      { role: 'lockbox', jwt: 'jwt-2' },
    ]);
  });

  it('reports a failed sign-in by its status code only', async () => {
    signIn = () => ({ status: 403, body: { errors: ['permission denied for jwt-1'] } });
    await expect(kubernetesKms().wrap(DEK)).rejects.toHaveProperty(
      'message',
      'transit sign-in failed (403)',
    );
    expect(transitCalls()).toEqual([]);
  });

  it('signs in again and retries once when a cached token is refused on encrypt', async () => {
    const k8s = kubernetesKms();
    await k8s.wrap(DEK);
    refused.add('token-1');
    expect((await k8s.wrap(DEK)).equals(WRAPPED)).toBe(true);
    expect(signIns()).toHaveLength(2);
    expect(transitCalls()).toEqual([
      { call: ENCRYPT, token: 'token-1' },
      { call: ENCRYPT, token: 'token-1' },
      { call: ENCRYPT, token: 'token-2' },
    ]);
  });

  it('signs in again and retries once when a cached token is refused on decrypt', async () => {
    const k8s = kubernetesKms();
    await k8s.unwrap(WRAPPED);
    refused.add('token-1');
    expect((await k8s.unwrap(WRAPPED)).equals(DEK)).toBe(true);
    expect(signIns()).toHaveLength(2);
    expect(transitCalls()).toEqual([
      { call: DECRYPT, token: 'token-1' },
      { call: DECRYPT, token: 'token-1' },
      { call: DECRYPT, token: 'token-2' },
    ]);
  });

  it('fails when the retry is refused as well', async () => {
    const k8s = kubernetesKms();
    await k8s.wrap(DEK);
    refused.add('token-1').add('token-2');
    await expect(k8s.wrap(DEK)).rejects.toHaveProperty('message', 'transit encrypt failed (403)');
    expect(signIns()).toHaveLength(2);
    expect(transitCalls().map(({ token }) => token)).toEqual(['token-1', 'token-1', 'token-2']);
  });

  it('does not sign in a second time when a token is refused straight after sign-in', async () => {
    refused.add('token-1');
    await expect(kubernetesKms().wrap(DEK)).rejects.toHaveProperty(
      'message',
      'transit encrypt failed (403)',
    );
    expect(signIns()).toHaveLength(1);
    expect(transitCalls()).toEqual([{ call: ENCRYPT, token: 'token-1' }]);
  });

  it('retries with the token another call has signed in for since', async () => {
    const k8s = kubernetesKms();
    await k8s.wrap(DEK);
    refused.add('token-1');
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    hold = ({ call, token }) => (call === DECRYPT && token === 'token-1' ? held : undefined);
    const slow = k8s.unwrap(WRAPPED);
    await k8s.wrap(DEK);
    release();
    expect((await slow).equals(DEK)).toBe(true);
    expect(signIns()).toHaveLength(2);
    expect(transitCalls().filter(({ call }) => call === DECRYPT)).toEqual([
      { call: DECRYPT, token: 'token-1' },
      { call: DECRYPT, token: 'token-2' },
    ]);
  });

  it('shares one sign-in between concurrent calls', async () => {
    const k8s = kubernetesKms();
    await Promise.all([k8s.wrap(DEK), k8s.unwrap(WRAPPED), k8s.wrap(DEK)]);
    expect(signIns()).toHaveLength(1);
    expect(transitCalls().map(({ token }) => token)).toEqual(['token-1', 'token-1', 'token-1']);
  });

  it('shares one new sign-in between concurrent calls whose cached token is refused', async () => {
    const k8s = kubernetesKms();
    await k8s.wrap(DEK);
    refused.add('token-1');
    await Promise.all([k8s.wrap(DEK), k8s.unwrap(WRAPPED), k8s.wrap(DEK)]);
    expect(signIns()).toHaveLength(2);
  });

  it('signs in again on the next call after a sign-in failed', async () => {
    const answer = signIn;
    signIn = () => ({ status: 503 });
    const k8s = kubernetesKms();
    const failed = await Promise.allSettled([k8s.wrap(DEK), k8s.unwrap(WRAPPED)]);
    expect(failed.map((result) => result.status)).toEqual(['rejected', 'rejected']);
    expect(signIns()).toHaveLength(1);
    signIn = answer;
    expect((await k8s.wrap(DEK)).equals(WRAPPED)).toBe(true);
    expect(signIns()).toHaveLength(2);
  });

  it('rejects a redirected sign-in and sends nothing to the redirect target', async () => {
    const target = await stubServer(() => ({
      status: 200,
      body: { auth: { client_token: 'token-from-target', lease_duration: LEASE_SECONDS } },
    }));
    try {
      signIn = () => ({ status: 307, location: `${target.url}/v1/auth/kubernetes/login` });
      await expect(kubernetesKms().wrap(DEK)).rejects.toThrow();
      expect(signIns()).toHaveLength(1);
      expect(transitCalls()).toEqual([]);
      expect(target.requests).toEqual([]);
    } finally {
      await target.close();
    }
  });

  it('gives a sign-in the same 5 second deadline as encrypt and decrypt', async () => {
    const deadline = vi.spyOn(AbortSignal, 'timeout');
    const send = fetch;
    const signals: unknown[] = [];
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
      signals.push(init?.signal);
      return send(input, init);
    });
    try {
      await kubernetesKms().wrap(DEK);
      expect(deadline.mock.calls).toEqual([[5000], [5000]]);
      expect(signals).toHaveLength(2);
      expect(signals[0]).toBe(deadline.mock.results[0]?.value);
      expect(signals[1]).toBe(deadline.mock.results[1]?.value);
    } finally {
      deadline.mockRestore();
    }
  });

  it('reports a sign-in answer it cannot use without quoting it', async () => {
    const message = 'transit sign-in failed (unexpected response)';
    signIn = () => ({ status: 200, body: { auth: { client_token: '', lease_duration: 'jwt-1' } } });
    await expect(kubernetesKms().wrap(DEK)).rejects.toHaveProperty('message', message);
    signIn = () => ({ status: 200, text: 'jwt-1 is not JSON' });
    await expect(kubernetesKms().wrap(DEK)).rejects.toHaveProperty('message', message);
    expect(transitCalls()).toEqual([]);
  });
});
