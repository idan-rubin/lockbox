import type { Config } from '../config.js';
import { LocalKms } from '../crypto/kms.js';
import { EnvelopeVaultProvider } from './envelope.js';
import type { VaultProvider } from './provider.js';
import { ProviderBackedVault } from './provider-backed.js';

export function createVaultProvider(config: Config): VaultProvider {
  switch (config.LOCKBOX_VAULT_PROVIDER) {
    case 'envelope': {
      const secret = config.LOCKBOX_KMS_SECRET ?? config.LOCKBOX_KMS_KEY_ID;
      return new EnvelopeVaultProvider(new LocalKms(config.LOCKBOX_KMS_KEY_ID, secret));
    }
    case 'provider-backed': {
      if (!config.LOCKBOX_VAULT_URL || !config.LOCKBOX_VAULT_TOKEN) {
        throw new Error('provider-backed vault requires LOCKBOX_VAULT_URL and LOCKBOX_VAULT_TOKEN');
      }
      return new ProviderBackedVault({
        baseUrl: config.LOCKBOX_VAULT_URL,
        token: config.LOCKBOX_VAULT_TOKEN,
      });
    }
  }
}
