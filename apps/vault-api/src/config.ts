import { z } from 'zod';

/** Environment configuration, validated at startup. Fail fast on bad config. */
const configSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().positive().default(8080),
  LOG_LEVEL: z.string().default('info'),

  // Datastores (optional: when absent, the service uses in-memory stores — dev/test only).
  DATABASE_URL: z.string().optional(),
  REDIS_URL: z.string().optional(),

  // Vault provider selection (pluggable; concrete provider is unnamed/config-driven).
  LOCKBOX_VAULT_PROVIDER: z.enum(['envelope', 'provider-backed']).default('envelope'),
  LOCKBOX_KMS_KEY_ID: z.string().default('local-dev'),
  // For the envelope provider in non-production: key material used to derive the local KEK.
  LOCKBOX_KMS_SECRET: z.string().optional(),
  // For the provider-backed vault: the compliant cloud vault endpoint + token (unnamed provider).
  LOCKBOX_VAULT_URL: z.string().optional(),
  LOCKBOX_VAULT_TOKEN: z.string().optional(),
  // KMS for the envelope provider: 'local' (dev only) or 'transit' (HashiCorp Vault transit).
  LOCKBOX_KMS: z.enum(['local', 'transit']).default('local'),
  LOCKBOX_TRANSIT_ADDR: z.string().optional(),
  LOCKBOX_TRANSIT_TOKEN: z.string().optional(),
  LOCKBOX_TRANSIT_KEY_NAME: z.string().default('lockbox'),

  // Security windows.
  LOCKBOX_CVV_TTL_MINUTES: z.coerce.number().int().positive().default(60),
  LOCKBOX_REVEAL_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(300),

  // Hosted-fields isolation: origin(s) allowed to call /api/iframe/* and embed the fields.
  LOCKBOX_IFRAME_ORIGIN: z.string().default('http://localhost:5173'),
  LOCKBOX_FRAME_ANCESTORS: z.string().default('http://localhost:3000'),

  // Where compiled SQL migrations live (applied on startup when DATABASE_URL is set).
  LOCKBOX_MIGRATIONS_DIR: z.string().default('drizzle'),

  // Optional dev/e2e bootstrap: seed a tenant + key pair so the service is usable without an
  // admin API. Provide all three to enable. The tenant id must be a UUID.
  LOCKBOX_SEED_TENANT_ID: z.string().optional(),
  LOCKBOX_SEED_PUBLIC_KEY: z.string().optional(),
  LOCKBOX_SEED_SECRET_KEY: z.string().optional(),

  // Browser sessions: HMAC secret to mint/verify user-bound client tokens (required in prod).
  LOCKBOX_SESSION_SECRET: z.string().optional(),
  LOCKBOX_SESSION_TTL_SECONDS: z.coerce.number().int().positive().default(900),
});

export type Config = z.infer<typeof configSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const config = configSchema.parse(env);
  if (config.NODE_ENV === 'production') {
    const problems: string[] = [];
    if (!config.DATABASE_URL) problems.push('DATABASE_URL is required');
    if (!config.REDIS_URL) problems.push('REDIS_URL is required');
    if (!config.LOCKBOX_SESSION_SECRET) problems.push('LOCKBOX_SESSION_SECRET is required');
    if (config.LOCKBOX_VAULT_PROVIDER === 'envelope' && config.LOCKBOX_KMS === 'local') {
      problems.push('LOCKBOX_KMS must not be "local" (use a real KMS such as transit)');
    }
    if (problems.length > 0) {
      throw new Error(`Invalid production configuration: ${problems.join('; ')}`);
    }
  }
  return config;
}
