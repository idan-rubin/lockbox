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

/** What a token that goes into a request header may hold: visible ASCII and nothing else. */
const HEADER_TOKEN = /^[\x21-\x7e]+$/;

/** A token as a request header sends it: without white space at its ends. */
const headerToken = z
  .string()
  .transform((token) => token.trim())
  .optional();

/** A service address as the clients join paths to it: without slashes at its end. */
const serviceAddress = z.string().transform((address) => {
  let end = address.length;
  while (end > 0 && address[end - 1] === '/') end -= 1;
  return address.slice(0, end);
});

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
  LOCKBOX_VAULT_URL: serviceAddress.optional(),
  LOCKBOX_VAULT_TOKEN: headerToken,
  LOCKBOX_KMS: z.enum(['local', 'transit']).default('local'),
  // Development only: lets the local KMS wrap card keys that are persisted to a database.
  LOCKBOX_ALLOW_LOCAL_KMS: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  // The local key that wrapped cards before a move to another KMS. It only ever unwraps.
  LOCKBOX_KMS_PREVIOUS_KEY_ID: z.string().optional(),
  LOCKBOX_KMS_PREVIOUS_SECRET: z.string().optional(),
  LOCKBOX_TRANSIT_ADDR: serviceAddress.optional(),
  LOCKBOX_TRANSIT_TOKEN: headerToken,
  LOCKBOX_TRANSIT_KEY_NAME: z.string().default('lockbox'),
  // How the vault signs in to Transit: with LOCKBOX_TRANSIT_TOKEN, or as the pod's service
  // account, which gets a short-lived token from Vault's Kubernetes auth method.
  LOCKBOX_TRANSIT_AUTH: z.enum(['token', 'kubernetes']).default('token'),
  LOCKBOX_TRANSIT_K8S_ROLE: z.string().optional(),
  LOCKBOX_TRANSIT_K8S_MOUNT: z
    .string()
    .regex(/^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*$/)
    .default('kubernetes'),
  LOCKBOX_TRANSIT_K8S_JWT_PATH: z
    .string()
    .default('/var/run/secrets/kubernetes.io/serviceaccount/token'),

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
  // The session secret before a rotation. It only ever verifies; sessions are minted with
  // LOCKBOX_SESSION_SECRET.
  LOCKBOX_SESSION_PREVIOUS_SECRET: z.string().optional(),
  LOCKBOX_SESSION_TTL_SECONDS: z.coerce.number().int().positive().default(900),

  // Successful reveals one tenant may make in a UTC day.
  LOCKBOX_REVEAL_DAILY_CAP: z.coerce.number().int().min(1).default(1000),
  // Days that expired reveal tokens, mandates and deleted cards are kept before the purge.
  LOCKBOX_RETENTION_DAYS: z.coerce.number().int().min(1).default(90),
  // Days that audit rows are kept. Never less than a year.
  LOCKBOX_AUDIT_RETENTION_DAYS: z.coerce.number().int().min(365).default(400),
  LOCKBOX_TENANT_TOKENIZATION_ATTEMPTS_PER_MINUTE: z.coerce.number().int().min(1).default(100),
  LOCKBOX_MAX_CARDS_PER_USER: z.coerce.number().int().min(1).default(20),
  LOCKBOX_MAX_CARDS_PER_TENANT: z.coerce.number().int().min(1).default(10_000),
  // Includes deleted cards until the retention purge removes their rows.
  LOCKBOX_MAX_CARD_ROWS_PER_USER: z.coerce.number().int().min(1).default(200),
  LOCKBOX_MAX_CARD_ROWS_PER_TENANT: z.coerce.number().int().min(1).default(20_000),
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

/** True when every `sslmode` the address sets is `verify-full`, and it sets at least one. */
function verifiesDatabaseCertificate(url: string): boolean {
  try {
    const modes = new URL(url).searchParams.getAll('sslmode');
    return modes.length > 0 && modes.every((mode) => mode === 'verify-full');
  } catch {
    return false;
  }
}

function hasPassword(url: string): boolean {
  try {
    return new URL(url).password !== '';
  } catch {
    return false;
  }
}

/** True when the vault wraps its data keys with Transit, which only the envelope vault does. */
function usesTransit(config: Config): boolean {
  return config.LOCKBOX_VAULT_PROVIDER === 'envelope' && config.LOCKBOX_KMS === 'transit';
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  if (!env.NODE_ENV) {
    throw new Error('Invalid configuration: NODE_ENV must be set explicitly');
  }
  const config = configSchema.parse(env);
  const problems: string[] = [];
  for (const scope of ['USER', 'TENANT'] as const) {
    const active = `LOCKBOX_MAX_CARDS_PER_${scope}` as const;
    const rows = `LOCKBOX_MAX_CARD_ROWS_PER_${scope}` as const;
    if (env[rows] === undefined) {
      config[rows] = Math.max(config[rows], config[active]);
    } else if (config[rows] < config[active]) {
      problems.push(`${rows} must be at least ${active}`);
    }
  }
  const isProd = config.NODE_ENV === 'production';
  // A configured database means persisted card data — hold it to production-grade key custody
  // regardless of NODE_ENV, so forgetting NODE_ENV=production cannot silently fail open.
  const persistent = Boolean(config.DATABASE_URL);

  if (isProd) {
    if (!config.DATABASE_URL) problems.push('DATABASE_URL is required');
    // These messages never quote the address: it holds the password.
    if (config.DATABASE_URL && !verifiesDatabaseCertificate(config.DATABASE_URL)) {
      problems.push('DATABASE_URL must set sslmode=verify-full in production');
    }
    if (!config.REDIS_URL) problems.push('REDIS_URL is required');
    if (config.REDIS_URL && !config.REDIS_URL.startsWith('rediss://')) {
      problems.push('REDIS_URL must use TLS (rediss://) in production');
    }
    if (config.REDIS_URL && !hasPassword(config.REDIS_URL)) {
      problems.push('REDIS_URL must include a password in production');
    }
    // The cache client reads the query of its address as options, and one of them is `tls`.
    if (config.REDIS_URL?.includes('?')) {
      problems.push('REDIS_URL must not carry query parameters in production');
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
    // Node checks no certificate with this set to 0: not the database's, the cache's or the
    // key service's.
    if (env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
      problems.push('NODE_TLS_REJECT_UNAUTHORIZED=0 must not be set in production');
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
      LOCKBOX_SESSION_PREVIOUS_SECRET: config.LOCKBOX_SESSION_PREVIOUS_SECRET,
      LOCKBOX_KMS_SECRET: config.LOCKBOX_KMS_SECRET,
      LOCKBOX_VAULT_TOKEN: config.LOCKBOX_VAULT_TOKEN,
      LOCKBOX_TRANSIT_TOKEN: config.LOCKBOX_TRANSIT_TOKEN,
    })) {
      if (value && DEV_SECRET_LITERALS.includes(value)) {
        problems.push(`${name} is a known dev placeholder; set a real secret`);
      }
    }
  }

  // These messages never quote the value: it is the token.
  for (const [name, value] of Object.entries({
    LOCKBOX_VAULT_TOKEN: config.LOCKBOX_VAULT_TOKEN,
    LOCKBOX_TRANSIT_TOKEN: config.LOCKBOX_TRANSIT_TOKEN,
  })) {
    if (value && !HEADER_TOKEN.test(value)) {
      problems.push(
        `${name} must contain only visible ASCII characters (no spaces or line breaks)`,
      );
    }
  }

  if (
    config.LOCKBOX_VAULT_PROVIDER === 'provider-backed' &&
    (isProd || persistent) &&
    !isHttps(config.LOCKBOX_VAULT_URL)
  ) {
    problems.push('LOCKBOX_VAULT_URL must be https when a database is configured or in production');
  }
  if (
    config.LOCKBOX_KMS === 'transit' &&
    (isProd || persistent) &&
    !isHttps(config.LOCKBOX_TRANSIT_ADDR)
  ) {
    problems.push(
      'LOCKBOX_TRANSIT_ADDR must be https when a database is configured or in production',
    );
  }
  if (usesTransit(config)) {
    const viaKubernetes = config.LOCKBOX_TRANSIT_AUTH === 'kubernetes';
    if (!viaKubernetes && !config.LOCKBOX_TRANSIT_TOKEN) {
      problems.push('LOCKBOX_TRANSIT_TOKEN is required when LOCKBOX_TRANSIT_AUTH=token');
    }
    if (viaKubernetes && !config.LOCKBOX_TRANSIT_K8S_ROLE) {
      problems.push('LOCKBOX_TRANSIT_K8S_ROLE is required when LOCKBOX_TRANSIT_AUTH=kubernetes');
    }
    // One way to sign in only, so no unused long-lived token stays in the environment.
    if (viaKubernetes && config.LOCKBOX_TRANSIT_TOKEN) {
      problems.push('LOCKBOX_TRANSIT_TOKEN must not be set when LOCKBOX_TRANSIT_AUTH=kubernetes');
    }
    if (!viaKubernetes) {
      // The environment as given: two of these have a default.
      for (const name of [
        'LOCKBOX_TRANSIT_K8S_ROLE',
        'LOCKBOX_TRANSIT_K8S_MOUNT',
        'LOCKBOX_TRANSIT_K8S_JWT_PATH',
      ]) {
        if (env[name]) {
          problems.push(`${name} is set but only read with LOCKBOX_TRANSIT_AUTH=kubernetes`);
        }
      }
    }
  }

  if (isProd || persistent) {
    if (!config.LOCKBOX_SESSION_SECRET) {
      problems.push('LOCKBOX_SESSION_SECRET is required');
    } else if (config.LOCKBOX_SESSION_SECRET.length < MIN_SECRET_LENGTH) {
      problems.push(`LOCKBOX_SESSION_SECRET must be at least ${MIN_SECRET_LENGTH} characters`);
    }
    if (
      config.LOCKBOX_SESSION_PREVIOUS_SECRET &&
      config.LOCKBOX_SESSION_PREVIOUS_SECRET.length < MIN_SECRET_LENGTH
    ) {
      problems.push(
        `LOCKBOX_SESSION_PREVIOUS_SECRET must be at least ${MIN_SECRET_LENGTH} characters`,
      );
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
  if (
    config.LOCKBOX_SESSION_PREVIOUS_SECRET &&
    config.LOCKBOX_SESSION_PREVIOUS_SECRET === config.LOCKBOX_SESSION_SECRET
  ) {
    problems.push('LOCKBOX_SESSION_PREVIOUS_SECRET must differ from LOCKBOX_SESSION_SECRET');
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

/** Settings that are accepted and still worth a line in the log when the vault starts. */
export function configWarnings(config: Config): string[] {
  if (
    config.NODE_ENV === 'production' &&
    usesTransit(config) &&
    config.LOCKBOX_TRANSIT_AUTH === 'token'
  ) {
    return [
      'LOCKBOX_TRANSIT_AUTH=token uses a long-lived Vault token; ' +
        'prefer LOCKBOX_TRANSIT_AUTH=kubernetes',
    ];
  }
  return [];
}
