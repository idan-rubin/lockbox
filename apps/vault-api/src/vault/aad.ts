/** Authenticated data that binds a stored secret to its tenant and card. */
export const panAad = (tenantId: string, cardId: string) => `${tenantId}:${cardId}:pan`;
export const cvvAad = (tenantId: string, cardId: string) => `${tenantId}:${cardId}:cvv`;
