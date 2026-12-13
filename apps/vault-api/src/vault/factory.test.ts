import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config.js';
import { LocalKms } from '../crypto/kms.js';
import { EnvelopeVaultProvider } from './envelope.js';
import { createVaultProvider } from './factory.js';

const pan = {
  tenantId: 't',
  classification: 'pan',
  value: '4242424242424242',
  aad: 't:c:pan',
} as const;

interface Call {
  url: string;
  token: string | undefined;
  body: unknown;
}

let calls: Call[] = [];

/** Answers every key service call: a sign-in gets a token, encrypt gets a wrapped key. */
function mockKeyService(): void {
  calls = [];
  const impl = (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers = init?.headers as Record<string, string> | undefined;
    calls.push({
      url: String(url instanceof Request ? url.url : url),
      token: headers?.['x-vault-token'],
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
    });
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          auth: { client_token: 'signed-in-token', lease_duration: 3600 },
          data: { ciphertext: 'vault:v1:abc' },
        }),
    } as unknown as Response);
  };
  vi.stubGlobal('fetch', vi.fn(impl));
}

describe('createVaultProvider', () => {
  it('reads records wrapped by the configured previous key', async () => {
    const before = new EnvelopeVaultProvider(new LocalKms('old', 'old-secret'));
    const { vaultRef } = await before.store(pan);

    const vault = createVaultProvider(
      loadConfig({
        NODE_ENV: 'test',
        LOCKBOX_KMS_KEY_ID: 'new',
        LOCKBOX_KMS_SECRET: 'new-secret',
        LOCKBOX_KMS_PREVIOUS_KEY_ID: 'old',
        LOCKBOX_KMS_PREVIOUS_SECRET: 'old-secret',
      }),
    );

    const { value } = await vault.reveal({ tenantId: 't', vaultRef, aad: pan.aad });
    expect(value).toBe(pan.value);
  });
});

describe('createVaultProvider with a Transit key service', () => {
  const transit = {
    NODE_ENV: 'test',
    LOCKBOX_KMS: 'transit',
    LOCKBOX_TRANSIT_ADDR: 'https://transit.example:8200',
  } as const;
  let dir: string;
  let jwtPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'lockbox-factory-'));
    jwtPath = join(dir, 'token');
    await writeFile(jwtPath, 'service-account-jwt');
    mockKeyService();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  });

  it('wraps with the configured token', async () => {
    const vault = createVaultProvider(
      loadConfig({ ...transit, LOCKBOX_TRANSIT_TOKEN: 'real-transit-token' }),
    );
    await vault.store(pan);
    expect(calls.map(({ url, token }) => ({ url, token }))).toEqual([
      {
        url: 'https://transit.example:8200/v1/transit/encrypt/lockbox',
        token: 'real-transit-token',
      },
    ]);
  });

  it('signs in as the service account when Kubernetes sign-in is configured', async () => {
    const vault = createVaultProvider(
      loadConfig({
        ...transit,
        LOCKBOX_TRANSIT_AUTH: 'kubernetes',
        LOCKBOX_TRANSIT_K8S_ROLE: 'lockbox-vault',
        LOCKBOX_TRANSIT_K8S_MOUNT: 'clusters/prod',
        LOCKBOX_TRANSIT_K8S_JWT_PATH: jwtPath,
      }),
    );
    await vault.store(pan);
    expect(calls.map(({ url, token }) => ({ url, token }))).toEqual([
      { url: 'https://transit.example:8200/v1/auth/clusters/prod/login', token: undefined },
      { url: 'https://transit.example:8200/v1/transit/encrypt/lockbox', token: 'signed-in-token' },
    ]);
    expect(calls[0]?.body).toEqual({ role: 'lockbox-vault', jwt: 'service-account-jwt' });
  });

  it('refuses to build a Transit client from settings that are incomplete', () => {
    const token = loadConfig({ ...transit, LOCKBOX_TRANSIT_TOKEN: 'real-transit-token' });
    const kubernetes = loadConfig({
      ...transit,
      LOCKBOX_TRANSIT_AUTH: 'kubernetes',
      LOCKBOX_TRANSIT_K8S_ROLE: 'lockbox-vault',
    });
    expect(() => createVaultProvider({ ...token, LOCKBOX_TRANSIT_TOKEN: undefined })).toThrow(
      'transit KMS requires LOCKBOX_TRANSIT_ADDR and LOCKBOX_TRANSIT_TOKEN',
    );
    expect(() => createVaultProvider({ ...token, LOCKBOX_TRANSIT_ADDR: undefined })).toThrow(
      'transit KMS requires LOCKBOX_TRANSIT_ADDR and LOCKBOX_TRANSIT_TOKEN',
    );
    expect(() =>
      createVaultProvider({ ...kubernetes, LOCKBOX_TRANSIT_K8S_ROLE: undefined }),
    ).toThrow('transit KMS requires LOCKBOX_TRANSIT_ADDR and LOCKBOX_TRANSIT_K8S_ROLE');
    expect(() => createVaultProvider({ ...kubernetes, LOCKBOX_TRANSIT_ADDR: undefined })).toThrow(
      'transit KMS requires LOCKBOX_TRANSIT_ADDR and LOCKBOX_TRANSIT_K8S_ROLE',
    );
  });
});
