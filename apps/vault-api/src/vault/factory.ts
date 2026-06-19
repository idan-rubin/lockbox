import type { Config } from '../config.js';
import { LocalKms } from '../crypto/kms.js';
import { EnvelopeVaultProvider } from './envelope.js';
import type { VaultProvider } from './provider.js';

export function createVaultProvider(config: Config): VaultProvider {
  switch (config.LOCKBOX_VAULT_PROVIDER) {
    case 'envelope': {
      const secret = config.LOCKBOX_KMS_SECRET ?? config.LOCKBOX_KMS_KEY_ID;
      return new EnvelopeVaultProvider(new LocalKms(config.LOCKBOX_KMS_KEY_ID, secret));
    }
    case 'provider-backed':
      // Wired per environment to a compliant cloud vault service (see deploy phase).
      throw new Error(
        'provider-backed vault is configured per environment and is not available in this build',
      );
  }
}
