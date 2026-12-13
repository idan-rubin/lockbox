import { randomBytes } from 'node:crypto';
import type { Config } from '../config.js';
import { type Kms, LocalKms } from '../crypto/kms.js';
import { type TransitAuth, TransitKms } from '../crypto/transit-kms.js';
import { EnvelopeVaultProvider } from './envelope.js';
import type { VaultProvider } from './provider.js';
import { ProviderBackedVault } from './provider-backed.js';

function transitAuth(config: Config): TransitAuth | null {
  if (config.LOCKBOX_TRANSIT_AUTH === 'kubernetes') {
    if (!config.LOCKBOX_TRANSIT_K8S_ROLE) return null;
    return {
      kind: 'kubernetes',
      role: config.LOCKBOX_TRANSIT_K8S_ROLE,
      mount: config.LOCKBOX_TRANSIT_K8S_MOUNT,
      jwtPath: config.LOCKBOX_TRANSIT_K8S_JWT_PATH,
    };
  }
  if (!config.LOCKBOX_TRANSIT_TOKEN) return null;
  return { kind: 'token', token: config.LOCKBOX_TRANSIT_TOKEN };
}

function createKms(config: Config): Kms {
  if (config.LOCKBOX_KMS === 'transit') {
    const auth = transitAuth(config);
    if (!config.LOCKBOX_TRANSIT_ADDR || !auth) {
      const credential =
        config.LOCKBOX_TRANSIT_AUTH === 'kubernetes'
          ? 'LOCKBOX_TRANSIT_K8S_ROLE'
          : 'LOCKBOX_TRANSIT_TOKEN';
      throw new Error(`transit KMS requires LOCKBOX_TRANSIT_ADDR and ${credential}`);
    }
    return new TransitKms({
      addr: config.LOCKBOX_TRANSIT_ADDR,
      keyName: config.LOCKBOX_TRANSIT_KEY_NAME,
      auth,
    });
  }
  // No explicit secret => non-persistent (loadConfig enforces it), so an ephemeral key is safe.
  const secret = config.LOCKBOX_KMS_SECRET ?? randomBytes(32).toString('hex');
  return new LocalKms(config.LOCKBOX_KMS_KEY_ID, secret);
}

// The local key that wrapped cards before a move to another KMS. It only ever unwraps.
function previousKms(config: Config): Kms[] {
  if (!config.LOCKBOX_KMS_PREVIOUS_KEY_ID || !config.LOCKBOX_KMS_PREVIOUS_SECRET) return [];
  return [new LocalKms(config.LOCKBOX_KMS_PREVIOUS_KEY_ID, config.LOCKBOX_KMS_PREVIOUS_SECRET)];
}

export function createVaultProvider(config: Config): VaultProvider {
  switch (config.LOCKBOX_VAULT_PROVIDER) {
    case 'envelope':
      return new EnvelopeVaultProvider(createKms(config), previousKms(config));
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
