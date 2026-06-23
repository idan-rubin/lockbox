import { afterEach, describe, expect, it, vi } from 'vitest';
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
