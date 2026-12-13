import type { CardVaultRef, Store } from '../store/types.js';
import { isRewrappable, type RewrappableVault, type VaultProvider } from './provider.js';

const PAGE_SIZE = 500;
const PROBES_PER_KEY = 3;

export interface KeyCheckSummary {
  cards: number;
  /** Cards whose reference does not parse. They name no key, so the check leaves them out. */
  unparseable: number;
}

interface HeldKey {
  current: boolean;
  probes: string[];
}

// One damaged record must not stop the vault; a wrong key unwraps none of them.
async function unwrapsAny(vault: RewrappableVault, vaultRefs: readonly string[]): Promise<boolean> {
  for (const vaultRef of vaultRefs) {
    const unwraps = await vault.verifyDataKey(vaultRef).then(
      () => true,
      () => false,
    );
    if (unwraps) return true;
  }
  return false;
}

/**
 * Refuses to serve unless the current key unwraps a data key it wrapped, every stored card names
 * a key this vault holds, and each of those keys unwraps the data key of a card it wrapped. It
 * reads every card and decrypts none; `admin verify-keys` decrypts each one. References that do
 * not parse are counted and left out.
 */
export async function assertCardKeysConfigured(
  store: Store,
  vault: VaultProvider,
): Promise<KeyCheckSummary> {
  const summary: KeyCheckSummary = { cards: 0, unparseable: 0 };
  if (!isRewrappable(vault)) return summary;
  try {
    await vault.verifyCurrentKey();
  } catch (cause) {
    throw new Error(
      'This vault cannot wrap and unwrap a data key with its current key. ' +
        'Check the key service settings: LOCKBOX_KMS, and for Transit LOCKBOX_TRANSIT_ADDR, ' +
        'LOCKBOX_TRANSIT_TOKEN and LOCKBOX_TRANSIT_KEY_NAME.',
      { cause },
    );
  }

  const missing = new Set<string>();
  let wrappedByMissing = 0;
  const held = new Map<string, HeldKey>();
  let afterId: string | null = null;
  for (;;) {
    const page: CardVaultRef[] = await store.listCardVaultRefs(afterId, PAGE_SIZE);
    for (const { vaultRef } of page) {
      summary.cards += 1;
      const key = vault.wrappingKey(vaultRef);
      if (key.id === null) {
        summary.unparseable += 1;
      } else if (key.state === 'unknown') {
        missing.add(key.id);
        wrappedByMissing += 1;
      } else {
        const known = held.get(key.id) ?? { current: key.state === 'current', probes: [] };
        if (known.probes.length < PROBES_PER_KEY) known.probes.push(vaultRef);
        held.set(key.id, known);
      }
    }
    const last = page.at(-1);
    if (!last || page.length < PAGE_SIZE) break;
    afterId = last.id;
  }

  if (missing.size > 0) {
    const ids = [...missing].sort().map((id) => `"${id}"`);
    throw new Error(
      `Stored cards were wrapped by ${ids.join(', ')}, which this vault does not hold. ` +
        'Set LOCKBOX_KMS_PREVIOUS_KEY_ID and LOCKBOX_KMS_PREVIOUS_SECRET to that key ' +
        `(see infra/k8s/README.md). Cards affected: ${wrappedByMissing} of ${summary.cards}.`,
    );
  }
  for (const [id, { current, probes }] of held) {
    if (await unwrapsAny(vault, probes)) continue;
    if (current) {
      throw new Error(
        `Stored cards wrapped by "${id}" do not unwrap with the current key of that name, ` +
          'so the key behind that name has changed. Restore the key that wrapped them: set ' +
          'LOCKBOX_KMS_SECRET to its secret for a local key, or point LOCKBOX_TRANSIT_ADDR at ' +
          'the Transit server that holds it.',
      );
    }
    throw new Error(
      `Stored cards wrapped by "${id}" do not decrypt with the previous key of that name. ` +
        'Set LOCKBOX_KMS_PREVIOUS_SECRET to the secret that wrapped them ' +
        '(see infra/k8s/README.md).',
    );
  }
  return summary;
}
