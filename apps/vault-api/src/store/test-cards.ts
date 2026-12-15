import { randomUUID } from 'node:crypto';
import type { CardRecord, Store } from './types.js';

export function cardRecord(overrides: Partial<CardRecord> = {}): CardRecord {
  const now = new Date();
  return {
    id: randomUUID(),
    tenantId: randomUUID(),
    userId: 'user-1',
    vaultRef: 'ref',
    last4: '4242',
    brand: 'visa',
    expMonth: 12,
    expYear: 2099,
    cardholderName: null,
    email: null,
    billingLine1: null,
    billingCity: null,
    billingState: null,
    billingZip: null,
    billingCountry: null,
    isDefault: false,
    isActive: true,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

export async function insertTestCard(store: Store, card: CardRecord): Promise<void> {
  await store.ensureTenant(card.tenantId, card.tenantId);
  const reserved = await store.reserveCard(card, {
    perUser: Infinity,
    perTenant: Infinity,
    rowsPerUser: Infinity,
    rowsPerTenant: Infinity,
  });
  if (!reserved) throw new Error('Could not reserve test card');
  await store.insertCard(card);
}
