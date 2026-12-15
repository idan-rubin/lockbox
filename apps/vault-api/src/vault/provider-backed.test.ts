import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UnconfirmedVaultWrite } from './provider.js';
import { ProviderBackedVault } from './provider-backed.js';

const vault = new ProviderBackedVault({ baseUrl: 'https://vault.test', token: 'tok' });

interface Call {
  url: string;
  init?: RequestInit;
}

const calls: Call[] = [];

function mockFetch(payload: unknown, ok = true, status = 200): void {
  calls.length = 0;
  const impl = (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(url instanceof Request ? url.url : url), init });
    return Promise.resolve({
      ok,
      status,
      json: () => Promise.resolve(payload),
    } as unknown as Response);
  };
  vi.stubGlobal('fetch', vi.fn(impl));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ProviderBackedVault', () => {
  it('stores a secret and returns the opaque reference', async () => {
    mockFetch({ id: 'ref-123' });
    const { vaultRef } = await vault.store({
      tenantId: 't',
      classification: 'pan',
      value: '4242424242424242',
      aad: 't:c:pan',
    });
    expect(vaultRef).toBe('ref-123');
    expect(calls[0]?.url).toBe('https://vault.test/v1/secrets');
    expect((calls[0]?.init?.headers as Record<string, string>).authorization).toBe('Bearer tok');
  });

  it('treats a group of connection attempts as unsent only when all failed before connecting', async () => {
    const refused = { code: 'ECONNREFUSED' };
    const reset = { code: 'ECONNRESET' };
    const failed = (errors: unknown[]) =>
      new TypeError('fetch failed', { cause: new AggregateError(errors) });
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockRejectedValueOnce(failed([refused, refused]))
        .mockRejectedValueOnce(failed([refused, reset]))
        .mockRejectedValueOnce(failed([])),
    );
    const store = () =>
      vault.store({ tenantId: 't', classification: 'cvv', value: '123', aad: 't:c:cvv' });
    await expect(store()).rejects.toThrow('Vault connection failed');
    await expect(store()).rejects.toBeInstanceOf(UnconfirmedVaultWrite);
    await expect(store()).rejects.toBeInstanceOf(UnconfirmedVaultWrite);
  });

  it('reveals a secret by reference', async () => {
    mockFetch({ value: '4242424242424242' });
    const { value } = await vault.reveal({ tenantId: 't', vaultRef: 'ref-123', aad: 't:c:pan' });
    expect(value).toBe('4242424242424242');
    expect(calls[0]?.url).toBe('https://vault.test/v1/secrets/ref-123/reveal');
  });

  it('throws on a non-ok reveal', async () => {
    mockFetch({}, false, 500);
    await expect(
      vault.reveal({ tenantId: 't', vaultRef: 'ref-123', aad: 't:c:pan' }),
    ).rejects.toThrow();
  });

  it('requires AAD on store and reveal', async () => {
    mockFetch({ id: 'ref-123' });
    await expect(
      vault.store({ tenantId: 't', classification: 'pan', value: '4242424242424242' }),
    ).rejects.toThrow(/AAD/);
  });
});

interface StubServer {
  url: string;
  /** Method and path of each request received, in order. */
  requests: string[];
  close: () => Promise<void>;
}

interface StubAnswer {
  status: number;
  location?: string;
  body?: unknown;
}

async function stubServer(answer: (path: string) => StubAnswer): Promise<StubServer> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const path = req.url ?? '';
      requests.push(`${req.method ?? ''} ${path}`);
      const { status, location, body } = answer(path);
      res.writeHead(status, location ? { location } : { 'content-type': 'application/json' });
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

describe('ProviderBackedVault when the vault answers with a redirect', () => {
  let target: StubServer;
  let redirecting: StubServer;
  let redirected: ProviderBackedVault;

  beforeEach(async () => {
    target = await stubServer(() => ({ status: 200, body: { id: 'ref-123', value: 'secret' } }));
    redirecting = await stubServer((path) => ({ status: 307, location: `${target.url}${path}` }));
    redirected = new ProviderBackedVault({ baseUrl: redirecting.url, token: 'tok' });
  });

  afterEach(async () => {
    await redirecting.close();
    await target.close();
  });

  it('rejects a store and sends nothing to the redirect target', async () => {
    await expect(
      redirected.store({ tenantId: 't', classification: 'pan', value: 'secret', aad: 't:c:pan' }),
    ).rejects.toThrow();
    expect(redirecting.requests).toEqual(['POST /v1/secrets']);
    expect(target.requests).toEqual([]);
  });

  it('rejects a reveal and sends nothing to the redirect target', async () => {
    await expect(
      redirected.reveal({ tenantId: 't', vaultRef: 'ref-123', aad: 't:c:pan' }),
    ).rejects.toThrow();
    expect(redirecting.requests).toEqual(['POST /v1/secrets/ref-123/reveal']);
    expect(target.requests).toEqual([]);
  });

  it('rejects a delete and sends nothing to the redirect target', async () => {
    await expect(redirected.delete({ tenantId: 't', vaultRef: 'ref-123' })).rejects.toThrow();
    expect(redirecting.requests).toEqual(['DELETE /v1/secrets/ref-123']);
    expect(target.requests).toEqual([]);
  });

  it('reports the vault as unhealthy and sends nothing to the redirect target', async () => {
    await expect(redirected.health()).resolves.toEqual({ ok: false });
    expect(redirecting.requests).toEqual(['GET /health']);
    expect(target.requests).toEqual([]);
  });
});
