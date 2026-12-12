import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { LocalKms } from '../crypto/kms.js';
import { EnvelopeVaultProvider } from './envelope.js';
import { createVaultProvider } from './factory.js';

describe('createVaultProvider', () => {
  it.fails('reads records wrapped by the configured previous key', async () => {
    const pan = {
      tenantId: 't',
      classification: 'pan',
      value: '4242424242424242',
      aad: 't:c:pan',
    } as const;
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
