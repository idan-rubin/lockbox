import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config.js';
import { createVaultProvider } from './factory.js';

const pan = {
  tenantId: 't',
  classification: 'pan',
  value: '4242424242424242',
  aad: 't:c:pan',
} as const;

/** Answers every request as both services would, and returns the addresses requested. */
function recordRequests(): string[] {
  const urls: string[] = [];
  const impl = (url: string | URL | Request): Promise<Response> => {
    urls.push(String(url instanceof Request ? url.url : url));
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ id: 'ref-123', data: { ciphertext: 'vault:v1:abc' } }),
    } as unknown as Response);
  };
  vi.stubGlobal('fetch', vi.fn(impl));
  return urls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('a service address with slashes at its end', () => {
  it.each(['https://transit.example:8200', 'https://transit.example:8200/'])(
    'reaches the key service at %s',
    async (LOCKBOX_TRANSIT_ADDR) => {
      const config = loadConfig({
        NODE_ENV: 'test',
        LOCKBOX_KMS: 'transit',
        LOCKBOX_TRANSIT_ADDR,
        LOCKBOX_TRANSIT_TOKEN: 'real-transit-token',
      });
      const urls = recordRequests();
      await createVaultProvider(config).store(pan);
      expect(urls).toEqual(['https://transit.example:8200/v1/transit/encrypt/lockbox']);
      expect(config.LOCKBOX_TRANSIT_ADDR).toBe('https://transit.example:8200');
    },
  );

  it.each(['https://vault.example', 'https://vault.example/'])(
    'reaches the external vault at %s',
    async (LOCKBOX_VAULT_URL) => {
      const config = loadConfig({
        NODE_ENV: 'test',
        LOCKBOX_VAULT_PROVIDER: 'provider-backed',
        LOCKBOX_VAULT_URL,
        LOCKBOX_VAULT_TOKEN: 'real-token',
      });
      const urls = recordRequests();
      await createVaultProvider(config).store(pan);
      expect(urls).toEqual(['https://vault.example/v1/secrets']);
      expect(config.LOCKBOX_VAULT_URL).toBe('https://vault.example');
    },
  );

  it('removes every slash at the end and none elsewhere', () => {
    const config = loadConfig({
      NODE_ENV: 'test',
      LOCKBOX_TRANSIT_ADDR: 'https://transit.example:8200/prefix//',
      LOCKBOX_VAULT_URL: 'https://vault.example/a/b///',
    });
    expect(config.LOCKBOX_TRANSIT_ADDR).toBe('https://transit.example:8200/prefix');
    expect(config.LOCKBOX_VAULT_URL).toBe('https://vault.example/a/b');
  });

  it('leaves an address that is not set as not set', () => {
    const config = loadConfig({ NODE_ENV: 'test' });
    expect(config.LOCKBOX_TRANSIT_ADDR).toBeUndefined();
    expect(config.LOCKBOX_VAULT_URL).toBeUndefined();
  });
});
