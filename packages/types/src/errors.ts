import { z } from 'zod';

/**
 * Stable, machine-readable error codes returned by the lockbox API.
 *
 * `cvv_expired` is load-bearing: existing server clients branch on
 * `error.code === 'cvv_expired'` to prompt for CVV re-entry. Do not rename.
 */
export const LockboxErrorCode = {
  CvvExpired: 'cvv_expired',
  CardNotFound: 'card_not_found',
  MandateNotFound: 'mandate_not_found',
  MandateAlreadyUsed: 'mandate_already_used',
  RevealTokenInvalid: 'reveal_token_invalid',
  RevealTokenExpired: 'reveal_token_expired',
  RevealTokenConsumed: 'reveal_token_consumed',
  Unauthorized: 'unauthorized',
  Forbidden: 'forbidden',
  ValidationError: 'validation_error',
  RateLimited: 'rate_limited',
  ServiceUnavailable: 'service_unavailable',
  Internal: 'internal_error',
} as const;

export type LockboxErrorCode = (typeof LockboxErrorCode)[keyof typeof LockboxErrorCode];

/**
 * Wire-compatible error envelope: `{ error: { code, message? } }`.
 * Mirrors the legacy vault's error shape so existing clients keep working unchanged.
 */
export const apiErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string().optional(),
  }),
});

export type ApiError = z.infer<typeof apiErrorSchema>;

/** Construct a wire-compatible error envelope. */
export function apiError(code: LockboxErrorCode, message?: string): ApiError {
  return { error: message === undefined ? { code } : { code, message } };
}
