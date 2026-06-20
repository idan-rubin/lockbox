/** Classification of a stored secret — drives handling and retention. */
export type SecretClassification = 'pan' | 'cvv';

export interface StoreInput {
  tenantId: string;
  classification: SecretClassification;
  value: string;
  /** Additional authenticated data binding the ciphertext to its context (e.g. tenant:card:pan). */
  aad?: string;
  /** Retention hint for transient secrets (CVV); providers should expire the value at this TTL. */
  ttlSeconds?: number;
}

export interface RevealInput {
  tenantId: string;
  vaultRef: string;
  aad?: string;
}

export interface DeleteInput {
  tenantId: string;
  vaultRef: string;
}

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
  store(input: StoreInput): Promise<{ vaultRef: string }>;
  reveal(input: RevealInput): Promise<{ value: string }>;
  delete(input: DeleteInput): Promise<void>;
  health(): Promise<{ ok: boolean }>;
}
