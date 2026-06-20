import type { FastifyServerOptions } from 'fastify';
import type { Config } from './config.js';

/**
 * Paths that must NEVER appear in logs. Cardholder data, secrets, and reveal tokens
 * are redacted at the logger level as a defense-in-depth control (see SECURITY.md).
 */
export const REDACT_PATHS = [
  'card_number',
  'card_cvv',
  'cvv',
  'pan',
  'pan_enc',
  'reveal_token',
  'vaultRef',
  '*.card_number',
  '*.card_cvv',
  '*.cvv',
  '*.reveal_token',
  '*.vaultRef',
  'req.headers["x-api-key"]',
  'req.headers["x-public-key"]',
  'req.headers.authorization',
];

export function buildLoggerOptions(config: Config): FastifyServerOptions['logger'] {
  if (config.NODE_ENV === 'test') {
    return false;
  }

  return {
    level: config.LOG_LEVEL,
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    transport: config.NODE_ENV === 'development' ? { target: 'pino-pretty' } : undefined,
  };
}
