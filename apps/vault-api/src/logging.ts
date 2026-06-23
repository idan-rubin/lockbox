import type { FastifyServerOptions } from 'fastify';
import type { Config } from './config.js';

/**
 * Paths that must NEVER appear in logs. Cardholder data, secrets, and reveal tokens
 * are redacted at the logger level as a defense-in-depth control (see SECURITY.md).
 */
const SENSITIVE_KEYS = [
  'card_number',
  'card_cvv',
  'cvv',
  'pan',
  'pan_enc',
  'reveal_token',
  'reveal_token_hash',
  'client_token',
  'vaultRef',
  'value',
];

export const REDACT_PATHS = [
  ...SENSITIVE_KEYS,
  ...SENSITIVE_KEYS.map((k) => `*.${k}`),
  'req.body',
  'req.headers["x-api-key"]',
  'req.headers["x-public-key"]',
  'req.headers["x-lockbox-session"]',
  'req.headers.authorization',
];

export function buildLoggerOptions(config: Config): FastifyServerOptions['logger'] {
  if (config.NODE_ENV === 'test') {
    return false;
  }

  return {
    level: config.LOG_LEVEL,
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    serializers: {
      err: (err: Error) => ({ type: err.name, message: err.message, stack: err.stack ?? '' }),
    },
    transport: config.LOG_PRETTY ? { target: 'pino-pretty' } : undefined,
  };
}
