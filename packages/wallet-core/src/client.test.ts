import { afterEach, describe, expect, it, vi } from 'vitest';
import { LockboxClient } from './client.js';

const client = new LockboxClient({
  apiUrl: 'https://vault.test',
  publicKey: 'pk_test',
  userId: 'user-1',
});

let lastUrl = '';
let lastInit: RequestInit | undefined;

function mockFetch(payload: unknown, ok = true, status = 200): void {
  lastUrl = '';
  lastInit = undefined;
  const impl = (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    lastUrl = String(url instanceof Request ? url.url : url);
    lastInit = init;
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

describe('LockboxClient', () => {
  it('lists payment methods with public-key headers', async () => {
    mockFetch([
      {
        id: 'pm_1',
        lastFourDigits: '4242',
        cardType: 'visa',
        expiryDate: '12/30',
        isDefault: true,
        isCvvValid: false,
      },
    ]);
    const list = await client.listPaymentMethods();
    expect(list).toHaveLength(1);
    expect(list[0]?.lastFourDigits).toBe('4242');
    expect(lastUrl).toBe('https://vault.test/api/v2/wallet/payment-methods');
    expect(lastInit?.headers).toMatchObject({ 'x-public-key': 'pk_test', 'x-user-id': 'user-1' });
  });

  it('deletes a card with a url-encoded id', async () => {
    mockFetch({});
    await client.deleteCard('card 1');
    expect(lastUrl).toBe('https://vault.test/api/iframe/cards/card%201');
    expect(lastInit?.method).toBe('DELETE');
  });

  it('sets a default card', async () => {
    mockFetch({});
    await client.setDefault('pm_1');
    expect(lastUrl).toBe('https://vault.test/api/iframe/cards/pm_1/default');
    expect(lastInit?.method).toBe('POST');
  });

  it('surfaces the server error message on failure', async () => {
    mockFetch({ error: { code: 'validation_error', message: 'Bad card' } }, false, 400);
    await expect(client.listPaymentMethods()).rejects.toThrow('Bad card');
  });
});
