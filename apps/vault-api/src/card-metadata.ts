import { tokenizeRequestSchema, type TokenizeRequest } from '@lockbox/types';
import { z } from 'zod';
import { detectBrand, luhnValid, normalizePan } from './card.js';
import { Errors } from './errors.js';
import type { CardVaultRef } from './store/types.js';
import { metadataAad } from './vault/aad.js';
import type { StoreInput, VaultProvider } from './vault/provider.js';

const requestMetadataSchema = tokenizeRequestSchema.pick({
  card_holder: true,
  email: true,
  billing: true,
});
// Older cards can have longer names and multiline addresses. Keep the stored
// shape independent of validation rules for new requests.
const storedMetadataSchema = z.strictObject({
  card_holder: z.string(),
  email: z.string().optional(),
  billing: z
    .strictObject({
      line1: z.string().optional(),
      city: z.string().optional(),
      state: z.string().optional(),
      zip_code: z.string().optional(),
      country: z.string().optional(),
    })
    .optional(),
});
type CardMetadata = z.infer<typeof storedMetadataSchema>;

function labelledSecurityCode(value: string): boolean {
  const words = value.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  // CID is also a name, as in "Avenida del Cid 123". Require an explicit label.
  return (
    /(?:^| )(?:cvv2?|cvc2?|csc|security code)(?: is | )?\d{3,4}(?: |$)/iu.test(words) ||
    /(?:^| )\d{3,4} (?:cvv2?|cvc2?|csc|security code)(?: |$)/iu.test(words) ||
    /^(?:cid (?:is )?\d{3,4}|\d{3,4} cid)$/iu.test(words) ||
    /\bcid\s*[:=#]\s*\d{3,4}\b/iu.test(value)
  );
}

function containsPan(value: string, field: string, pan?: string): boolean {
  // A numeric mailbox and domain can look like a card number when joined.
  const boundary = field === 'email' ? /[^\d\s\p{Pd}]+/u : /[^\d\s\p{P}\p{S}]+/u;
  // Match complete digit groups so an apartment number or expiry can sit beside a PAN.
  for (const part of value.split(boundary)) {
    const groups = part.match(/\d+/g) ?? [];
    if (pan && groups.join('').includes(pan)) return true;
    for (let start = 0; start < groups.length; start++) {
      let digits = '';
      for (let end = start; end < groups.length; end++) {
        digits += groups[end];
        if (digits.length > 19) break;
        if (digits.length >= 13 && detectBrand(digits) !== 'unknown' && luhnValid(digits)) {
          return true;
        }
      }
    }
  }
  return false;
}

export function containsCardData(
  value: string,
  field: string,
  cvv?: string,
  pan?: string,
): boolean {
  const normalized = value.normalize('NFKC');
  const compact = normalized.replace(/[^\p{L}\p{N}]/gu, '');
  if (compact === cvv || labelledSecurityCode(normalized) || containsPan(normalized, field, pan)) {
    return true;
  }
  if (field === 'zip_code' || (field === 'country' && /^\d{3}$/.test(compact))) return false;
  return /^\p{Nd}{3,4}$/u.test(compact);
}

export function metadataInput(
  tenantId: string,
  cardId: string,
  input: TokenizeRequest,
): StoreInput | null {
  const parsed = requestMetadataSchema.safeParse(input);
  if (!parsed.success) throw Errors.validation('Invalid card metadata');
  const { card_holder, email, billing } = parsed.data;
  const fields = { card_holder, email, ...billing };
  const pan = normalizePan(input.card_number);
  if (
    Object.entries(fields).some(
      ([key, value]) => value && containsCardData(value, key, input.cvv, pan),
    )
  ) {
    throw Errors.validation('Card numbers and security codes belong only in the card fields');
  }
  return storedMetadataInput(tenantId, cardId, parsed.data);
}

export function storedMetadataInput(
  tenantId: string,
  cardId: string,
  metadata: CardMetadata,
): StoreInput | null {
  const { card_holder, email, billing } = metadata;
  if (!card_holder && !email && !Object.values(billing ?? {}).some(Boolean)) return null;
  return {
    tenantId,
    classification: 'metadata',
    aad: metadataAad(tenantId, cardId),
    value: JSON.stringify(storedMetadataSchema.parse(metadata)),
  };
}

export async function readMetadata(
  vault: VaultProvider,
  card: CardVaultRef,
  signal?: AbortSignal,
): Promise<CardMetadata> {
  const { tenantId, id, metadataRef } = card;
  if (metadataRef === null) return { card_holder: '' };
  try {
    const { value } = await vault.reveal({
      tenantId,
      vaultRef: metadataRef,
      aad: metadataAad(tenantId, id),
      signal,
    });
    return storedMetadataSchema.parse(JSON.parse(value));
  } catch {
    // JSON and schema errors can include fragments of the decrypted record.
    throw Errors.unavailable();
  }
}

const LIST_TIMEOUT_MS = 5000;
const LIST_CONCURRENCY = 20;

export async function readCardholderNames(vault: VaultProvider, cards: readonly CardVaultRef[]) {
  const names = new Map<string, string>();
  const queue = cards.values();
  const controller = new AbortController();
  const { signal } = controller;
  async function readNext() {
    for (const card of queue) {
      if (signal.aborted) return;
      const metadata = await readMetadata(vault, card, signal).catch(() => null);
      if (metadata && !signal.aborted) names.set(card.id, metadata.card_holder);
    }
  }

  // A provider may still be waiting on a shared key-service login when the deadline expires.
  const timer = setTimeout(() => controller.abort(), LIST_TIMEOUT_MS);
  const expired = new Promise<void>((resolve) =>
    signal.addEventListener('abort', () => resolve(), { once: true }),
  );
  try {
    const workers = Array.from({ length: Math.min(cards.length, LIST_CONCURRENCY) }, readNext);
    await Promise.race([Promise.all(workers), expired]);
    return names;
  } finally {
    clearTimeout(timer);
  }
}
