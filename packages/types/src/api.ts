import { z } from 'zod';

/**
 * Backend (server-to-server) contract for the lockbox vault API.
 *
 * These schemas are byte-compatible with the legacy third-party vault's `/api/v2/*`
 * surface, so existing server clients only need to repoint their base URL. The
 * snake_case field names on the reveal payload are load-bearing — do not rename.
 */

/** Canonical header names (kept identical to the legacy contract). */
export const LockboxHeaders = {
  /** Server secret key — authorizes mandate creation + reveal-token minting. */
  ApiKey: 'x-api-key',
  /**
   * DEPRECATED legacy wire constant. The public key is NOT accepted as a credential: a
   * browser-exposable key can never assert a user (IDOR), so browser/iframe traffic uses a
   * server-minted, user-bound session token (`Session`) instead. Retained only so existing
   * clients that still send the header get a clean 401 rather than a protocol mismatch.
   */
  PublicKey: 'x-public-key',
  /** End-user identifier within a tenant. */
  UserId: 'x-user-id',
  /** Server-minted, user-bound session token presented by the browser SDK/iframe. */
  Session: 'x-lockbox-session',
} as const;

const CONTROL_CHARACTER = /\p{Cc}/u;

/**
 * Free text from a caller, at most `max` characters long. Control characters, newlines and
 * tabs included, are refused: the text ends up in logs, audit rows and pages, one line each.
 */
export function freeText(max: number): z.ZodString {
  return z
    .string()
    .max(max)
    .refine((text) => !CONTROL_CHARACTER.test(text), 'must not contain control characters');
}

export const mandateMode = z.enum(['live', 'test', 'sandbox']);
export type MandateMode = z.infer<typeof mandateMode>;

// --- POST /api/v2/mandate/create ---
export const createMandateRequestSchema = z.object({
  // Text fields keep a loose shape (length-capped) for byte-compat — escape them at the render
  // sink. merchant_link is the likely href sink, so it is pinned to an http(s) URL to block
  // javascript:/data: stored-XSS payloads.
  product: freeText(512),
  price: z.number().finite().nonnegative().max(1e12),
  currency: freeText(8),
  merchant: freeText(256),
  merchant_link: freeText(2048).refine((u) => {
    try {
      const p = new URL(u);
      return p.protocol === 'http:' || p.protocol === 'https:';
    } catch {
      return false;
    }
  }, 'merchant_link must be an http(s) URL'),
  product_description: freeText(2048),
  /** Optional: bind this mandate (and its later reveal) to a specific saved card. */
  card_id: z.string().uuid().optional(),
  mode: mandateMode.default('live'),
});
export type CreateMandateRequest = z.infer<typeof createMandateRequestSchema>;

export const createMandateResponseSchema = z.object({
  mandate_id: z.string(),
  request_id: z.string().nullable(),
  created_at: z.string().nullable(),
});
export type CreateMandateResponse = z.infer<typeof createMandateResponseSchema>;

// --- POST /api/v2/wallet/request_card_reveal_token ---
export const requestRevealTokenRequestSchema = z.object({
  mandate_id: z.string().uuid(),
});
export type RequestRevealTokenRequest = z.infer<typeof requestRevealTokenRequestSchema>;

export const requestRevealTokenResponseSchema = z.object({
  reveal_token: z.string(),
  expires_at: z.string().nullable(),
});
export type RequestRevealTokenResponse = z.infer<typeof requestRevealTokenResponseSchema>;

// --- GET /api/v2/wallet/reveal_card_details (Authorization: Bearer <reveal_token>) ---
export const revealCardDetailsResponseSchema = z.object({
  card_number: z.string(),
  /** "MM/YY" */
  card_exp: z.string(),
  card_cvv: z.string(),
  card_holder: z.string(),
  email: z.string().nullable().optional(),
  zip_code: z.string().nullable().optional(),
  billing_address: z.string().nullable().optional(),
  city: z.string().nullable().optional(),
  state: z.string().nullable().optional(),
});
export type RevealCardDetailsResponse = z.infer<typeof revealCardDetailsResponseSchema>;

// --- GET /api/v2/wallet/payment-methods (server-minted session token, or secret key) ---
export const paymentMethodSchema = z.object({
  id: z.string(),
  lastFourDigits: z.string(),
  cardType: z.string(),
  cardHolderName: z.string().nullable().optional(),
  /** "MM/YY" */
  expiryDate: z.string(),
  isDefault: z.boolean(),
  isCvvValid: z.boolean(),
  cvvAvailableUntil: z.string().nullable().optional(),
});
export type PaymentMethod = z.infer<typeof paymentMethodSchema>;

export const paymentMethodsResponseSchema = z.array(paymentMethodSchema);
export type PaymentMethodsResponse = z.infer<typeof paymentMethodsResponseSchema>;

// --- POST /api/v2/session ---
export const createSessionResponseSchema = z.object({
  client_token: z.string(),
  expires_at: z.string(),
});
export type CreateSessionResponse = z.infer<typeof createSessionResponseSchema>;
