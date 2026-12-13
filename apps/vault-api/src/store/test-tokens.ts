import { randomUUID } from 'node:crypto';
import type { RevealTokenRecord, Store } from './types.js';

/** Seed a token with its own mandate when the test does not already have one. */
export async function insertTestRevealToken(
  store: Store,
  token: RevealTokenRecord,
  mandateCreatedAt = token.createdAt,
): Promise<void> {
  await store.insertMandate({
    id: token.mandateId,
    tenantId: token.tenantId,
    userId: token.userId,
    product: 'p',
    price: '1.00',
    currency: 'USD',
    merchant: 'm',
    merchantLink: 'https://m.example',
    productDescription: 'd',
    mode: 'test',
    requestId: randomUUID(),
    createdAt: mandateCreatedAt,
  });
  const result = await saveTestRevealToken(store, token);
  if (result !== 'inserted') throw new Error(result);
}

/** Seed the issuing key when the test only supplies its id. */
export async function saveTestRevealToken(store: Store, token: RevealTokenRecord) {
  if (!(await store.findApiKeyById(token.keyId))) {
    await store.insertApiKey({
      id: token.keyId,
      tenantId: token.tenantId,
      kind: 'secret',
      keyHash: randomUUID(),
      mode: 'test',
    });
  }
  return store.insertRevealToken(token, () => token.createdAt);
}
