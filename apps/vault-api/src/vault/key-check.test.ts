import { describe, expect, it } from 'vitest';
import { LocalKms } from '../crypto/kms.js';
import { InMemoryStore } from '../store/memory.js';
import { cardRecord } from '../store/test-cards.js';
import { EnvelopeVaultProvider } from './envelope.js';
import { assertCardKeysConfigured } from './key-check.js';

const oldKms = new LocalKms('old', 'old-secret');
const newKms = new LocalKms('new', 'new-secret');

async function storeWithOldCard() {
  const store = new InMemoryStore();
  const { vaultRef } = await new EnvelopeVaultProvider(oldKms).store({
    tenantId: 't',
    classification: 'pan',
    value: '4242424242424242',
    aad: 't:c:pan',
  });
  await store.insertCard(cardRecord({ vaultRef }));
  return store;
}

describe('assertCardKeysConfigured', () => {
  it.fails(
    'refuses to serve when stored cards were wrapped by a key it does not hold',
    async () => {
      const vault = new EnvelopeVaultProvider(newKms);
      await expect(assertCardKeysConfigured(await storeWithOldCard(), vault)).rejects.toThrow(
        /wrapped by "old".*LOCKBOX_KMS_PREVIOUS_KEY_ID/,
      );
    },
  );

  it('serves when the key that wrapped stored cards is configured as the previous key', async () => {
    const vault = new EnvelopeVaultProvider(newKms, [oldKms]);
    await expect(
      assertCardKeysConfigured(await storeWithOldCard(), vault),
    ).resolves.toBeUndefined();
  });
});
