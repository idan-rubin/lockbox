import { LockboxErrorCode } from '@lockbox/types';

/** A domain/HTTP error carrying a stable machine-readable code. */
export class AppError extends Error {
  constructor(
    readonly code: LockboxErrorCode,
    readonly statusCode: number,
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'AppError';
  }
}

export const Errors = {
  rateLimited: () => new AppError(LockboxErrorCode.RateLimited, 429, 'Too many requests.'),
  cvvExpired: () =>
    new AppError(LockboxErrorCode.CvvExpired, 400, 'CVV expired. Please re-enter CVV.'),
  cardNotFound: () => new AppError(LockboxErrorCode.CardNotFound, 404, 'Card not found.'),
  mandateNotFound: () => new AppError(LockboxErrorCode.MandateNotFound, 404, 'Mandate not found.'),
  mandateAlreadyUsed: () =>
    new AppError(LockboxErrorCode.MandateAlreadyUsed, 409, 'Mandate has already been used.'),
  revealTokenInvalid: () =>
    new AppError(LockboxErrorCode.RevealTokenInvalid, 401, 'Invalid reveal token.'),
  revealTokenExpired: () =>
    new AppError(LockboxErrorCode.RevealTokenExpired, 401, 'Reveal token expired.'),
  revealTokenConsumed: () =>
    new AppError(LockboxErrorCode.RevealTokenConsumed, 401, 'Reveal token already used.'),
  unauthorized: (message?: string) =>
    new AppError(LockboxErrorCode.Unauthorized, 401, message ?? 'Unauthorized.'),
  forbidden: (message?: string) =>
    new AppError(LockboxErrorCode.Forbidden, 403, message ?? 'Forbidden.'),
  validation: (message?: string) =>
    new AppError(LockboxErrorCode.ValidationError, 400, message ?? 'Validation error.'),
  unavailable: () =>
    new AppError(LockboxErrorCode.ServiceUnavailable, 503, 'Service temporarily unavailable.'),
} as const;
