import { afterEach, describe, expect, it, vi } from 'vitest';

const api = 'https://vault.lockbox.local';
const shop = 'https://app.lockbox.local';
const mixed = `http://localhost:3000,${shop},http://127.0.0.1:3001`;

function load(hostname: string, allowed: string, vault = api) {
  vi.stubGlobal('location', { hostname });
  vi.stubGlobal('document', {
    querySelector: (selector: string) => {
      if (selector === 'meta[name="lockbox-api"]') return { content: vault };
      if (selector === 'meta[name="lockbox-origins"]') return { content: allowed };
      return null;
    },
  });
  return import('./config.js');
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('hosted fields configuration', () => {
  it('keeps HTTPS checkout working when the image also lists local development apps', async () => {
    const config = await load('fields.lockbox.local', `${mixed},https://second.example:443`);
    expect(config.ALLOWED_ORIGINS).toEqual([shop, 'https://second.example']);
    expect(config.VAULT_API_URL).toBe(api);
  });

  it('applies the same rule to the Vite configuration', async () => {
    vi.stubEnv('VITE_ALLOWED_ORIGINS', mixed);
    vi.stubEnv('VITE_VAULT_API_URL', api);
    const config = await load('fields.lockbox.local', '', '');
    expect(config.ALLOWED_ORIGINS).toEqual([shop]);
  });

  it.each(['localhost', '127.0.0.1'])('supports local development on %s', async (host) => {
    const config = await load(host, mixed, 'http://localhost:8080');
    expect(config.ALLOWED_ORIGINS).toEqual(mixed.split(','));
    expect(config.VAULT_API_URL).toBe('http://localhost:8080');
  });

  it('requires a usable embedding origin on a custom hostname', async () => {
    await expect(load('fields.lockbox.local', 'http://localhost:3000')).rejects.toThrow(
      'VITE_ALLOWED_ORIGINS',
    );
  });

  it('rejects a local HTTP API on a custom hostname', async () => {
    await expect(load('fields.lockbox.local', shop, 'http://127.0.0.1:8080')).rejects.toThrow(
      'VITE_VAULT_API_URL',
    );
  });

  it.each(['http://app.example', 'http://localhost:3000/path'])(
    'still rejects invalid entries such as %s',
    async (entry) => {
      await expect(load('fields.lockbox.local', `${shop},${entry}`)).rejects.toThrow(
        'Expected a plain HTTPS origin',
      );
    },
  );
});
