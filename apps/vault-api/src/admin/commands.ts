import type { Store } from '../store/types.js';
import type { VaultProvider } from '../vault/provider.js';

export interface AdminDeps {
  store: Store;
  vault: VaultProvider;
  out: (line: string) => void;
}

/** Runs one operator command and returns its exit code. */
export function runAdmin(_args: readonly string[], _deps: AdminDeps): Promise<number> {
  return Promise.reject(new Error('not implemented'));
}
