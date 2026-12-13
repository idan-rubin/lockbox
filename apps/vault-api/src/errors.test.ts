import { describe, expect, it } from 'vitest';
import {
  AppError,
  databaseErrorCode,
  Errors,
  errorType,
  isConnectionError,
  isQueryError,
} from './errors.js';

function serverError(code: string): Error {
  return Object.assign(new Error('duplicate key value "jane@example.com"'), {
    severity: 'ERROR',
    code,
  });
}

function wrappedQueryError(cause: unknown): Error {
  return Object.assign(new Error('Failed query: select 1\nparams: jane@example.com', { cause }), {
    query: 'select 1',
    params: ['jane@example.com'],
  });
}

describe('Errors', () => {
  it('carries an internal reason on 401 and 403 errors beside the public message', () => {
    const unauthorized = Errors.unauthorized('Invalid API key', 'invalid_api_key');
    expect(unauthorized).toBeInstanceOf(AppError);
    expect(unauthorized).toMatchObject({
      statusCode: 401,
      code: 'unauthorized',
      message: 'Invalid API key',
      reason: 'invalid_api_key',
    });
    expect(Errors.forbidden(undefined, 'tenant_suspended')).toMatchObject({
      statusCode: 403,
      code: 'forbidden',
      message: 'Forbidden.',
      reason: 'tenant_suspended',
    });
    // Without one the error has no reason, which is how reveal token errors stay.
    expect(Errors.unauthorized().reason).toBeUndefined();
    expect(Errors.forbidden('No').reason).toBeUndefined();
    expect(Errors.revealTokenInvalid().reason).toBeUndefined();
  });
});

describe('isQueryError', () => {
  it('recognises an error that carries a statement or its values', () => {
    expect(isQueryError(wrappedQueryError(undefined))).toBe(true);
    expect(isQueryError(Object.assign(new Error('x'), { query: 'select 1' }))).toBe(true);
    expect(isQueryError(Object.assign(new Error('x'), { params: [] }))).toBe(true);
    expect(isQueryError(Object.assign(new Error('x'), { parameters: [] }))).toBe(true);
  });

  it('recognises a database server error, also when another error wraps it', () => {
    expect(isQueryError(serverError('23505'))).toBe(true);
    expect(
      isQueryError(
        new Error('outer', { cause: new Error('mid', { cause: serverError('23505') }) }),
      ),
    ).toBe(true);
  });

  it('does not take other errors or values for query errors', () => {
    expect(isQueryError(new Error('boom'))).toBe(false);
    expect(isQueryError(Errors.unavailable())).toBe(false);
    expect(isQueryError(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }))).toBe(false);
    expect(isQueryError('a string')).toBe(false);
    expect(isQueryError(null)).toBe(false);
  });

  it('stops following a chain of causes that loops', () => {
    const looping: Error & { cause?: unknown } = new Error('loop');
    looping.cause = looping;
    expect(isQueryError(looping)).toBe(false);
  });
});

describe('isConnectionError', () => {
  const refused = Object.assign(new Error('connect ECONNREFUSED 192.0.2.10:5432'), {
    errno: -111,
    code: 'ECONNREFUSED',
    syscall: 'connect',
    address: '192.0.2.10',
    port: 5432,
  });

  it('recognises a system error that names an address or a host, also when another error wraps it', () => {
    const notFound = Object.assign(new Error('getaddrinfo ENOTFOUND db.example.test'), {
      errno: -3008,
      code: 'ENOTFOUND',
      syscall: 'getaddrinfo',
      hostname: 'db.example.test',
    });
    expect(isConnectionError(refused)).toBe(true);
    expect(isConnectionError(notFound)).toBe(true);
    expect(isConnectionError(new Error('outer', { cause: refused }))).toBe(true);
  });

  it('recognises the connection error of the database client', () => {
    const timedOut = Object.assign(new Error('write CONNECT_TIMEOUT db.example.test:5432'), {
      code: 'CONNECT_TIMEOUT',
      errno: 'CONNECT_TIMEOUT',
      address: 'db.example.test',
      port: 5432,
    });
    expect(isConnectionError(timedOut)).toBe(true);
    expect(databaseErrorCode(timedOut)).toBe('CONNECT_TIMEOUT');
  });

  it('does not take other errors or values for connection errors', () => {
    const missingFile = Object.assign(new Error("ENOENT: no such file or directory, open 'x'"), {
      errno: -2,
      code: 'ENOENT',
      syscall: 'open',
      path: 'x',
    });
    expect(isConnectionError(missingFile)).toBe(false);
    expect(isConnectionError(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }))).toBe(
      false,
    );
    expect(isConnectionError(new Error('boom'))).toBe(false);
    expect(isConnectionError(Errors.unavailable())).toBe(false);
    expect(isConnectionError('192.0.2.10')).toBe(false);
    expect(isConnectionError(null)).toBe(false);
  });
});

describe('databaseErrorCode', () => {
  it('prefers the database server’s code over a code further out in the chain', () => {
    const outer = Object.assign(wrappedQueryError(serverError('23505')), { code: 'OUTER' });
    expect(databaseErrorCode(outer)).toBe('23505');
    expect(databaseErrorCode(serverError('57014'))).toBe('57014');
  });

  it('falls back to the client’s own code when the server sent none', () => {
    const timeout = Object.assign(new Error('connect timeout'), { code: 'CONNECT_TIMEOUT' });
    expect(databaseErrorCode(wrappedQueryError(timeout))).toBe('CONNECT_TIMEOUT');
  });

  it('answers nothing for an error without a code, or with one that is not a short code', () => {
    expect(databaseErrorCode(new Error('boom'))).toBeUndefined();
    expect(databaseErrorCode('a string')).toBeUndefined();
    expect(databaseErrorCode(Object.assign(new Error('x'), { code: 42 }))).toBeUndefined();
    expect(
      databaseErrorCode(Object.assign(new Error('x'), { code: 'free text with jane@example.com' })),
    ).toBeUndefined();
    expect(
      databaseErrorCode(Object.assign(new Error('x'), { code: 'X'.repeat(41) })),
    ).toBeUndefined();
  });
});

describe('errorType', () => {
  it('names the kind of value that was thrown', () => {
    expect(errorType(new TypeError('boom'))).toBe('TypeError');
    expect(errorType(Errors.unavailable())).toBe('AppError');
    expect(errorType('a string')).toBe('string');
    expect(errorType(null)).toBe('null');
    expect(errorType({ name: 42 })).toBe('object');
  });
});
