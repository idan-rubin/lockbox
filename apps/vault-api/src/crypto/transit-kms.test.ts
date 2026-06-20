import { afterEach, describe, expect, it, vi } from 'vitest';
import { TransitKms } from './transit-kms.js';

const kms = new TransitKms({ addr: 'https://vault.test', token: 'tok', keyName: 'lockbox' });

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
