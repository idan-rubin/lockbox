import { isIP } from 'node:net';
import { z } from 'zod';

const MAX_CVV_TTL_MINUTES = 60;
const MIN_SECRET_LENGTH = 32;

const DEV_SECRET_LITERALS = [
  'change-me',
  'dev-only-do-not-use-in-prod',
  'dev-session-secret-change-me',
  'dev-session-secret-change-me-please',
  'local-dev-secret-change-me',
  'local-dev-session-secret-change-me',
  'local-dev',
];

const configSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().positive().default(8080),
  LOG_LEVEL: z.string().default('info'),
  // Pretty (pino-pretty) logs are a local-dev nicety; pino-pretty is a devDependency and is
  // absent from the production image. Deployed environments always emit JSON. Off by default;
  // `pnpm dev` opts in. Never couple this to NODE_ENV (the prod image lacks the transport).
  LOG_PRETTY: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  LOCKBOX_TRUST_PROXY: z.string().optional(),

  DATABASE_URL: z.string().optional(),
  REDIS_URL: z.string().optional(),

  LOCKBOX_VAULT_PROVIDER: z.enum(['envelope', 'provider-backed']).default('envelope'),
  LOCKBOX_KMS_KEY_ID: z.string().default('local-dev'),
  LOCKBOX_KMS_SECRET: z.string().optional(),
  LOCKBOX_VAULT_URL: z.string().optional(),
  LOCKBOX_VAULT_TOKEN: z.string().optional(),
  LOCKBOX_KMS: z.enum(['local', 'transit']).default('local'),
  // Development only: lets the local KMS wrap card keys that are persisted to a database.
  LOCKBOX_ALLOW_LOCAL_KMS: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  // The local key that wrapped cards before a move to another KMS. It only ever unwraps.
  LOCKBOX_KMS_PREVIOUS_KEY_ID: z.string().optional(),
  LOCKBOX_KMS_PREVIOUS_SECRET: z.string().optional(),
  LOCKBOX_TRANSIT_ADDR: z.string().optional(),
  LOCKBOX_TRANSIT_TOKEN: z.string().optional(),
  LOCKBOX_TRANSIT_KEY_NAME: z.string().default('lockbox'),

  LOCKBOX_CVV_TTL_MINUTES: z.coerce
    .number()
    .int()
    .positive()
    .max(MAX_CVV_TTL_MINUTES)
    .default(MAX_CVV_TTL_MINUTES),
  LOCKBOX_REVEAL_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().max(3600).default(300),

  LOCKBOX_IFRAME_ORIGIN: z.string().default('http://localhost:5173'),
  LOCKBOX_FRAME_ANCESTORS: z.string().default('http://localhost:3000'),
  LOCKBOX_CORS_ORIGINS: z.string().optional(),

  LOCKBOX_MIGRATIONS_DIR: z.string().default('drizzle'),

  LOCKBOX_SEED_TENANT_ID: z.string().optional(),
  LOCKBOX_SEED_PUBLIC_KEY: z.string().optional(),
  LOCKBOX_SEED_SECRET_KEY: z.string().optional(),

  LOCKBOX_SESSION_SECRET: z.string().optional(),
  LOCKBOX_SESSION_TTL_SECONDS: z.coerce.number().int().positive().default(900),
});

export type Config = z.infer<typeof configSchema>;

function isHttps(url: string | undefined): boolean {
  return !!url && url.startsWith('https://');
}

function origins(csv: string): string[] {
  return csv
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
}

function isPublicHttpsOrigin(origin: string): boolean {
  try {
    const u = new URL(origin);
    return u.protocol === 'https:' && u.hostname !== 'localhost' && u.hostname !== '127.0.0.1';
  } catch {
    return false;
  }
}

function isProxyAddress(entry: string): boolean {
  const [address = '', prefix, ...rest] = entry.split('/');
  const version = isIP(address);
  if (version === 0 || rest.length > 0) return false;
  if (prefix === undefined) return true;
  if (!/^\d{1,3}$/.test(prefix)) return false;
  const bits = Number(prefix);
  return bits >= 8 && bits <= (version === 4 ? 32 : 128);
}

function isProxyAddressList(value: string | undefined): boolean {
  const entries = (value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  return entries.length > 0 && entries.every(isProxyAddress);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  if (!env.NODE_ENV) {
    throw new Error('Invalid configuration: NODE_ENV must be set explicitly');
  }
  const config = configSchema.parse(env);
  const problems: string[] = [];
  const isProd = config.NODE_ENV === 'production';
  // A configured database means persisted card data — hold it to production-grade key custody
  // regardless of NODE_ENV, so forgetting NODE_ENV=production cannot silently fail open.
  const persistent = Boolean(config.DATABASE_URL);

  if (isProd) {
    if (!config.DATABASE_URL) problems.push('DATABASE_URL is required');
    if (!config.REDIS_URL) problems.push('REDIS_URL is required');
    if (config.REDIS_URL && !config.REDIS_URL.startsWith('rediss://')) {
      problems.push('REDIS_URL must use TLS (rediss://) in production');
    }
    for (const o of [
      ...origins(config.LOCKBOX_IFRAME_ORIGIN),
      ...origins(config.LOCKBOX_FRAME_ANCESTORS),
      ...(config.LOCKBOX_CORS_ORIGINS ? origins(config.LOCKBOX_CORS_ORIGINS) : []),
    ]) {
      if (!isPublicHttpsOrigin(o)) {
        problems.push(`origin must be a non-localhost https URL in production: ${o}`);
      }
    }
    if (
      config.LOCKBOX_SEED_TENANT_ID ||
      config.LOCKBOX_SEED_PUBLIC_KEY ||
      config.LOCKBOX_SEED_SECRET_KEY
    ) {
      problems.push('LOCKBOX_SEED_* must not be set in production');
    }
    if (config.LOCKBOX_ALLOW_LOCAL_KMS) {
      problems.push('LOCKBOX_ALLOW_LOCAL_KMS must not be set in production');
    }
    if (!isProxyAddressList(config.LOCKBOX_TRUST_PROXY)) {
      problems.push(
        'LOCKBOX_TRUST_PROXY must list the ingress proxy addresses or CIDR ranges in production',
      );
    }
  }

  if (config.NODE_ENV !== 'development') {
    for (const [name, value] of Object.entries({
      LOCKBOX_SESSION_SECRET: config.LOCKBOX_SESSION_SECRET,
      LOCKBOX_KMS_SECRET: config.LOCKBOX_KMS_SECRET,
      LOCKBOX_VAULT_TOKEN: config.LOCKBOX_VAULT_TOKEN,
      LOCKBOX_TRANSIT_TOKEN: config.LOCKBOX_TRANSIT_TOKEN,
    })) {
      if (value && DEV_SECRET_LITERALS.includes(value)) {
        problems.push(`${name} is a known dev placeholder; set a real secret`);
      }
    }
  }

  if (
    config.LOCKBOX_VAULT_PROVIDER === 'provider-backed' &&
    isProd &&
    !isHttps(config.LOCKBOX_VAULT_URL)
  ) {
    problems.push('LOCKBOX_VAULT_URL must be https in production');
  }
  if (config.LOCKBOX_KMS === 'transit' && isProd && !isHttps(config.LOCKBOX_TRANSIT_ADDR)) {
    problems.push('LOCKBOX_TRANSIT_ADDR must be https in production');
  }

  if (isProd || persistent) {
    if (!config.LOCKBOX_SESSION_SECRET) {
      problems.push('LOCKBOX_SESSION_SECRET is required');
    } else if (config.LOCKBOX_SESSION_SECRET.length < MIN_SECRET_LENGTH) {
      problems.push(`LOCKBOX_SESSION_SECRET must be at least ${MIN_SECRET_LENGTH} characters`);
    }
    if (config.LOCKBOX_VAULT_PROVIDER === 'envelope' && config.LOCKBOX_KMS === 'local') {
      if (isProd) {
        problems.push('LOCKBOX_KMS must not be "local" (use a real KMS such as transit)');
      } else if (!config.LOCKBOX_ALLOW_LOCAL_KMS) {
        problems.push(
          'LOCKBOX_KMS must not be "local" when a database is configured ' +
            '(use transit, or set LOCKBOX_ALLOW_LOCAL_KMS=true for local development)',
        );
      } else if (!config.LOCKBOX_KMS_SECRET) {
        problems.push('LOCKBOX_KMS_SECRET is required when persisting with the local KMS');
      } else if (config.LOCKBOX_KMS_SECRET.length < MIN_SECRET_LENGTH) {
        problems.push(`LOCKBOX_KMS_SECRET must be at least ${MIN_SECRET_LENGTH} characters`);
      }
    }
  }
  const previousKeyId = config.LOCKBOX_KMS_PREVIOUS_KEY_ID;
  const previousSecret = config.LOCKBOX_KMS_PREVIOUS_SECRET;
  // The id the envelope vault looks keys up by. A previous key of the same id is never used.
  const currentKeyId =
    config.LOCKBOX_KMS === 'transit'
      ? `transit:${config.LOCKBOX_TRANSIT_KEY_NAME}`
      : config.LOCKBOX_KMS_KEY_ID;
  if ((previousKeyId || previousSecret) && config.LOCKBOX_VAULT_PROVIDER !== 'envelope') {
    problems.push(
      'LOCKBOX_KMS_PREVIOUS_KEY_ID and LOCKBOX_KMS_PREVIOUS_SECRET need ' +
        'LOCKBOX_VAULT_PROVIDER=envelope (no other vault provider reads them)',
    );
  } else if (Boolean(previousKeyId) !== Boolean(previousSecret)) {
    problems.push(
      'LOCKBOX_KMS_PREVIOUS_KEY_ID and LOCKBOX_KMS_PREVIOUS_SECRET must be set together',
    );
  } else if (previousKeyId === currentKeyId) {
    problems.push(
      config.LOCKBOX_KMS === 'transit'
        ? `LOCKBOX_KMS_PREVIOUS_KEY_ID must differ from the current key id "${currentKeyId}"`
        : 'LOCKBOX_KMS_PREVIOUS_KEY_ID must differ from LOCKBOX_KMS_KEY_ID',
    );
  }
  if (problems.length > 0) {
    throw new Error(`Invalid configuration: ${problems.join('; ')}`);
  }
  return config;
}
