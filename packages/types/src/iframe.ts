import { z } from 'zod';
import { freeText } from './api.js';

/**
 * Hosted-fields (iframe) contract.
 *
 * These endpoints are called by the lockbox hosted-fields app from the isolated origin,
 * authenticated with a server-minted, user-bound session token. The tokenize and card
 * routes also accept the secret key; a public key is accepted nowhere. They can tokenize
 * and manage a user's cards but can NEVER reveal a PAN/CVV. This protocol is lockbox's own
 * (the legacy vault's internal protocol is private; only the public component API matches).
 */

// --- REST: POST /api/iframe/tokenize ---
export const billingSchema = z.object({
  line1: freeText(256).optional(),
  city: freeText(128).optional(),
  state: freeText(128).optional(),
  zip_code: freeText(32).optional(),
  country: freeText(64).optional(),
});
export type Billing = z.infer<typeof billingSchema>;

export const tokenizeRequestSchema = z.object({
  // Format (Luhn/brand/expiry) is validated server-side; the bound here just caps abuse.
  card_number: z.string().min(12).max(40),
  /** "MM/YY" or "MM/YYYY" */
  card_exp: z.string().max(10),
  /** Optional: capturing CVV at add-time also starts the validity window. */
  cvv: z
    .string()
    .regex(/^\d{3,4}$/)
    .optional(),
  card_holder: freeText(256),
  email: freeText(320).optional(),
  billing: billingSchema.optional(),
});
export type TokenizeRequest = z.infer<typeof tokenizeRequestSchema>;

export const capturedPaymentMethodSchema = z.object({
  id: z.string(),
  cardType: z.string(),
  lastFourDigits: z.string(),
  /** "MM/YY" */
  expiryDate: z.string(),
});
export type CapturedPaymentMethod = z.infer<typeof capturedPaymentMethodSchema>;

export const tokenizeResponseSchema = z.object({
  paymentMethod: capturedPaymentMethodSchema,
});
export type TokenizeResponse = z.infer<typeof tokenizeResponseSchema>;

// --- REST: POST /api/iframe/cvv ---
export const submitCvvRequestSchema = z.object({
  cardId: z.string().uuid(),
  cvv: z.string().regex(/^\d{3,4}$/),
});
export type SubmitCvvRequest = z.infer<typeof submitCvvRequestSchema>;

export const submitCvvResponseSchema = z.object({
  /** ISO timestamp */
  cvvAvailableUntil: z.string(),
});
export type SubmitCvvResponse = z.infer<typeof submitCvvResponseSchema>;

// --- postMessage protocol ---
export const POSTMESSAGE_SOURCE = 'lockbox' as const;

export const collectionSection = z.enum(['contact', 'payment', 'billing']);
export type CollectionSection = z.infer<typeof collectionSection>;

export type IframeOperation = 'add' | 'cvv' | 'recollect-cvv';

interface Envelope<TType extends string, TPayload> {
  source: typeof POSTMESSAGE_SOURCE;
  type: TType;
  channelId: string;
  payload: TPayload;
}

// host -> iframe (commands; never carry card data)
export type HostToIframeMessage =
  | Envelope<
      'lockbox_init',
      {
        clientToken: string;
        mode: 'collect' | 'cvv';
        sections: CollectionSection[];
        styles?: Record<string, unknown>;
        placeholders?: Record<string, string>;
      }
    >
  | Envelope<
      'lockbox_start',
      { operation: IframeOperation; operationData?: Record<string, unknown> }
    >
  | Envelope<'lockbox_update_styles', { styles: Record<string, unknown> }>
  | Envelope<'lockbox_clear', Record<string, never>>;

// iframe -> host (results + status; only non-sensitive data)
export type IframeToHostMessage =
  | Envelope<'lockbox_iframe_ready', { elementId: string }>
  | Envelope<'lockbox_iframe_resize', { height: number }>
  | Envelope<'lockbox_iframe_status', { isValid: boolean; isEmpty: boolean; cardBrand?: string }>
  | Envelope<
      'lockbox_result',
      {
        success: boolean;
        result?: CapturedPaymentMethod;
        error?: { code: string; message?: string };
      }
    >
  | Envelope<'lockbox_validation_error', { errors: { field: string; message: string }[] }>;

export type LockboxMessage = HostToIframeMessage | IframeToHostMessage;

/** Type guard for any well-formed lockbox postMessage envelope. */
export function isLockboxMessage(value: unknown): value is LockboxMessage {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { source?: unknown }).source === POSTMESSAGE_SOURCE &&
    typeof (value as { type?: unknown }).type === 'string' &&
    typeof (value as { channelId?: unknown }).channelId === 'string'
  );
}
