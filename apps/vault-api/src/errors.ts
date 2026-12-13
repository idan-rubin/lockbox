import { LockboxErrorCode } from '@lockbox/types';

/** A domain/HTTP error carrying a stable machine-readable code. */
export class AppError extends Error {
  constructor(
    readonly code: LockboxErrorCode,
    readonly statusCode: number,
    message?: string,
    /** Why the request was refused, for the audit trail and the log. Never sent to the client. */
    readonly reason?: string,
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
  unauthorized: (message?: string, reason?: string) =>
    new AppError(LockboxErrorCode.Unauthorized, 401, message ?? 'Unauthorized.', reason),
  forbidden: (message?: string, reason?: string) =>
    new AppError(LockboxErrorCode.Forbidden, 403, message ?? 'Forbidden.', reason),
  validation: (message?: string) =>
    new AppError(LockboxErrorCode.ValidationError, 400, message ?? 'Validation error.'),
  unavailable: () =>
    new AppError(LockboxErrorCode.ServiceUnavailable, 503, 'Service temporarily unavailable.'),
} as const;

const MAX_CAUSE_DEPTH = 8;
// A SQLSTATE, or a database client's or the system's own code such as CONNECT_TIMEOUT.
const CODE_SHAPE = /^[A-Z0-9_]{1,40}$/;

function causeChain(err: unknown): Record<string, unknown>[] {
  const chain: Record<string, unknown>[] = [];
  let current = err;
  while (chain.length < MAX_CAUSE_DEPTH && typeof current === 'object' && current !== null) {
    const link = current as Record<string, unknown>;
    chain.push(link);
    current = link.cause;
  }
  return chain;
}

function isServerError(link: Record<string, unknown>): boolean {
  return typeof link.code === 'string' && 'severity' in link;
}

/**
 * True for an error from a database query, or one that wraps such an error. The query layer
 * and the database client put the statement and its bound values into the message and into
 * fields of these errors, so nothing of them but their kind and code may be logged or shown.
 */
export function isQueryError(err: unknown): boolean {
  return causeChain(err).some(
    (link) => 'query' in link || 'params' in link || 'parameters' in link || isServerError(link),
  );
}

/**
 * True for an error about a connection that could not be made or was lost, or one that wraps
 * such an error: a system error or the database client's own, which name the other end in the
 * message and in these fields. A transaction hands it on as it is, where a statement wraps it
 * in a query error.
 */
export function isConnectionError(err: unknown): boolean {
  return causeChain(err).some((link) => 'address' in link || 'hostname' in link);
}

/** The database's code for a failure, else the client's own. Undefined when there is none. */
export function databaseErrorCode(err: unknown): string | undefined {
  const coded = causeChain(err).filter(
    (link) => typeof link.code === 'string' && CODE_SHAPE.test(link.code),
  );
  const link = coded.find(isServerError) ?? coded[0];
  return link?.code as string | undefined;
}

/** The kind of a thrown value: an error's name, otherwise what `typeof` says. */
export function errorType(err: unknown): string {
  if (err instanceof Error) return err.name;
  return err === null ? 'null' : typeof err;
}
