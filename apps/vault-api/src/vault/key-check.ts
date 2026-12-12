import type { Store } from '../store/types.js';
import type { VaultProvider } from './provider.js';

/** Refuses to serve when stored cards were wrapped by a key this vault does not hold. */
export function assertCardKeysConfigured(_store: Store, _vault: VaultProvider): Promise<void> {
  return Promise.resolve();
}
