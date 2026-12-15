import type { CardVaultRef } from '../store/types.js';

/** Authenticated data that binds a stored secret to its tenant and card. */
export const panAad = (tenantId: string, cardId: string) => `${tenantId}:${cardId}:pan`;
export const metadataAad = (tenantId: string, cardId: string) => `${tenantId}:${cardId}:metadata`;
export const cvvAad = (tenantId: string, cardId: string) => `${tenantId}:${cardId}:cvv`;

export function cardSecrets({ id, tenantId, vaultRef, metadataRef }: CardVaultRef) {
  const pan = { id, tenantId, vaultRef, field: 'vaultRef' as const, aad: panAad(tenantId, id) };
  if (metadataRef === null) return [pan];
  return [
    pan,
    {
      id,
      tenantId,
      vaultRef: metadataRef,
      field: 'metadataRef' as const,
      aad: metadataAad(tenantId, id),
    },
  ];
}

export type CardSecret = ReturnType<typeof cardSecrets>[number];
