import { tokenizeRequestSchema } from '@lockbox/types';
import type { z } from 'zod';
import { Errors } from './errors.js';
import type { CardVaultRef } from './store/types.js';
import { metadataAad } from './vault/aad.js';
import type { StoreInput, VaultProvider } from './vault/provider.js';

const metadataSchema = tokenizeRequestSchema.pick({
  card_holder: true,
  email: true,
  billing: true,
});
type CardMetadata = z.infer<typeof metadataSchema>;

export function containsCardData(value: string, field: string, cvv?: string): boolean {
  const normalized = value.normalize('NFKC');
  const compact = normalized.replace(/[^\p{L}\p{N}]/gu, '');
  return (
    /\p{Nd}{12}/u.test(compact) ||
    /(?:cvv|cvc|cid|securitycode)\p{Nd}{3,4}/iu.test(compact) ||
    compact === cvv ||
    (field !== 'zip_code' && /^\p{Nd}{3,4}$/u.test(compact))
  );
}

export function metadataInput(
  tenantId: string,
  cardId: string,
  input: CardMetadata & { cvv?: string },
): StoreInput | null {
  const parsed = metadataSchema.safeParse(input);
  if (!parsed.success) throw Errors.validation('Invalid card metadata');
  const { card_holder, email, billing } = parsed.data;
  const fields = { card_holder, email, ...billing };
  if (
    Object.entries(fields).some(([key, value]) => value && containsCardData(value, key, input.cvv))
  ) {
    throw Errors.validation('Card numbers and security codes belong only in the card fields');
  }
  if (!Object.values(fields).some(Boolean)) return null;
  return {
    tenantId,
    classification: 'metadata',
    aad: metadataAad(tenantId, cardId),
    value: JSON.stringify(parsed.data),
  };
}

export async function readMetadata(
  vault: VaultProvider,
  card: CardVaultRef,
): Promise<CardMetadata> {
  const { tenantId, id, metadataRef } = card;
  if (metadataRef === null) return { card_holder: '' };
  try {
    const { value } = await vault.reveal({
      tenantId,
      vaultRef: metadataRef,
      aad: metadataAad(tenantId, id),
    });
    return metadataSchema.parse(JSON.parse(value));
  } catch {
    // JSON and schema errors can include fragments of the decrypted record.
    throw Errors.unavailable();
  }
}
