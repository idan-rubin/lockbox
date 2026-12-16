/** Classification of a stored secret — drives handling and retention. */
export type SecretClassification = 'pan' | 'cvv' | 'metadata';

export interface StoreInput {
  tenantId: string;
  classification: SecretClassification;
  value: string;
  /** Additional authenticated data binding the ciphertext to its context (e.g. tenant:card:pan). */
  aad?: string;
  /** Retention hint for transient secrets (CVV); providers should expire the value at this TTL. */
  ttlSeconds?: number;
  /** Retries during migration must resolve to the same live object after an interrupted write. */
  idempotencyKey?: string;
}

export interface RevealInput {
  signal?: AbortSignal;
  tenantId: string;
  vaultRef: string;
  aad?: string;
}

export interface DeleteInput {
  tenantId: string;
  vaultRef: string;
}

/** The provider may have stored a secret without returning a usable reference. */
export class UnconfirmedVaultWrite extends Error {}

/**
 * Pluggable, provider-agnostic secret store.
 *
 * Implementations either keep the plaintext in a compliant cloud vault (and return an
 * opaque handle) or encrypt locally and return self-contained ciphertext. The concrete
 * provider is selected by configuration and is intentionally unnamed in this codebase.
 *
 * `reveal` is the ONLY method that returns plaintext — callers MUST audit and rate-limit it.
 */
export interface VaultProvider {
  readonly name: string;
  /** Deleting the database reference alone leaves a live object at the provider. */
  readonly storesExternally?: boolean;
  store(input: StoreInput): Promise<{ vaultRef: string }>;
  reveal(input: RevealInput): Promise<{ value: string }>;
  delete(input: DeleteInput): Promise<void>;
  health(): Promise<{ ok: boolean }>;
}

/** How a stored reference relates to the keys this vault is configured with. */
export type KeyState = 'current' | 'previous' | 'unknown';

/** The key a stored reference names. `id` is null when the reference cannot be read. */
export interface WrappingKey {
  id: string | null;
  state: KeyState;
}

/** A provider whose stored references can be moved from a previous key to the current one. */
export interface RewrappableVault {
  wrappingKey(vaultRef: string): WrappingKey;
  /** Checks that a reference still decrypts with a configured key. Returns no plaintext. */
  verify(input: RevealInput): Promise<void>;
  /** Checks that the current key unwraps a data key it wrapped. Reads no stored reference. */
  verifyCurrentKey(): Promise<void>;
  /** Checks that the key a reference names unwraps its data key. The payload stays sealed. */
  verifyDataKey(vaultRef: string): Promise<void>;
  /** Wraps the reference's data key under the current key. The ciphertext is left as it is. */
  rewrap(vaultRef: string): Promise<{ vaultRef: string }>;
}

export function isRewrappable(vault: VaultProvider): vault is VaultProvider & RewrappableVault {
  return 'rewrap' in vault;
}
