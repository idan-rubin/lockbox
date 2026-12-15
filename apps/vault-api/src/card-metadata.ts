import { tokenizeRequestSchema } from '@lockbox/types';
import type { z } from 'zod';
import { luhnValid, normalizePan } from './card.js';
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

function labelledSecurityCode(value: string): boolean {
  const words = value.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  // CID is also a name, as in "Avenida del Cid 123". Require an explicit label.
  return (
    /(?:^| )(?:cvv2?|cvc2?|csc|security code) (?:is )?\d{3,4}(?: |$)/iu.test(words) ||
    /(?:^| )\d{3,4} (?:cvv2?|cvc2?|csc|security code)(?: |$)/iu.test(words) ||
    /^(?:cid (?:is )?\d{3,4}|\d{3,4} cid)$/iu.test(words) ||
    /\bcid\s*[:=#]\s*\d{3,4}\b/iu.test(value)
  );
}

export function containsCardData(
  value: string,
  field: string,
  cvv?: string,
  pan?: string,
): boolean {
  const normalized = value.normalize('NFKC');
  const compact = normalized.replace(/[^\p{L}\p{N}]/gu, '');
  if (compact === cvv || compact === pan || labelledSecurityCode(normalized)) return true;
  const numbers = compact.match(/\d+/g) ?? [];
  if (numbers.some((number) => number.length >= 13 && number.length <= 19 && luhnValid(number))) {
    return true;
  }
  if (field === 'zip_code' || (field === 'country' && /^\d{3}$/.test(compact))) return false;
  return /^\p{Nd}{3,4}$/u.test(compact);
}

export function metadataInput(
  tenantId: string,
  cardId: string,
  input: CardMetadata & { cvv?: string; card_number?: string },
): StoreInput | null {
  const parsed = metadataSchema.safeParse(input);
  if (!parsed.success) throw Errors.validation('Invalid card metadata');
  const { card_holder, email, billing } = parsed.data;
  const fields = { card_holder, email, ...billing };
  const pan = input.card_number && normalizePan(input.card_number);
  if (
    Object.entries(fields).some(
      ([key, value]) => value && containsCardData(value, key, input.cvv, pan),
    )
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
