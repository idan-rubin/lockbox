import { randomUUID } from 'node:crypto';
import type { CardRecord } from './types.js';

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
