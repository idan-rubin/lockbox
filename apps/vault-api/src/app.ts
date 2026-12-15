import { randomBytes } from 'node:crypto';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import { apiError, LockboxErrorCode, LockboxHeaders } from '@lockbox/types';
import Fastify, { type FastifyRequest, LogController } from 'fastify';
import type { Redis } from 'ioredis';
import {
  hasZodFastifySchemaValidationErrors,
  isResponseSerializationError,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { AuthFailureLimiter } from './audit/auth-failures.js';
import {
  type AuditStore,
  InMemoryAuditStore,
  LoggingAuditStore,
  recordBestEffort,
  tokenHashPrefix,
} from './audit/store.js';
import {
  authenticate,
  authenticateBrowser,
  authenticateSession,
  headerString,
  presentedBearerToken,
} from './auth/context.js';
import { hashSecret } from './auth/keys.js';
import {
  InMemorySessionRevocationStore,
  type SessionRevocationStore,
} from './auth/session-revocation.js';
import { SessionSigner } from './auth/session.js';
import { type Clock, systemClock } from './clock.js';
import type { Config } from './config.js';
import { type CvvStore, InMemoryCvvStore } from './cvv/store.js';
import { AppError, Errors } from './errors.js';
import { buildLoggerOptions } from './logging.js';
import { healthRoutes } from './routes/health.js';
import { iframeRoutes } from './routes/iframe.js';
import { publicV1Routes } from './routes/public-v1.js';
import { VaultService } from './service.js';
import { InMemoryStore } from './store/memory.js';
import type { Store } from './store/types.js';
import { createVaultProvider } from './vault/factory.js';
import { assertCardKeysConfigured } from './vault/key-check.js';

// Sign-in failures with a key or a session this vault issued. Nobody can make these up, so the
// budget of their address is the only limit on their audit rows.
const KNOWN_CREDENTIAL = new Set([
  'revoked_api_key',
  'expired_api_key',
  'source_not_allowed',
  'tenant_not_active',
  'session_revoked',
  'session_key_inactive',
]);

export interface BuildAppOptions {
  config: Config;
  store?: Store;
  cvv?: CvvStore;
  audit?: AuditStore;
  revocations?: SessionRevocationStore;
  clock?: Clock;
  rateLimitRedis?: Redis;
}

declare module 'fastify' {
  interface FastifyContextConfig {
    rateLimitAuth?: 'server' | 'browser' | 'session';
  }
}

async function rateLimitKey(
  req: FastifyRequest,
  store: Store,
  sessions: SessionSigner,
  revocations: SessionRevocationStore,
  clock: Clock,
): Promise<string> {
  const mode = req.routeOptions.config.rateLimitAuth;
  if (!mode) return req.ip;

  try {
    const now = clock();
    const auth =
      mode === 'server'
        ? await authenticate(req, store, now)
        : mode === 'session'
          ? await authenticateSession(req, store, sessions, revocations, now)
          : await authenticateBrowser(req, store, sessions, revocations, now);
    return auth.credential === 'api-key'
      ? `tenant:${auth.tenantId}`
      : `user:${JSON.stringify([auth.tenantId, auth.userId])}`;
  } catch (err) {
    // A caller that is turned away is counted by address. The route answers it.
    if (err instanceof AppError && (err.statusCode === 401 || err.statusCode === 403)) {
      return req.ip;
    }
    throw err;
  }
}

// Fastify's default 404 message includes the raw URL outside the request serializer.
class RequestLogController extends LogController {
  override routeNotFound(req: FastifyRequest): void {
    if (!this.isLogDisabled(req)) req.log.info('route not found');
  }
}

function parseTrustProxy(value: string | undefined): boolean | string[] {
  // Legacy hop counts cannot identify the connecting proxy. Fastify disables trust for them.
  if (!value || /^\d+$/.test(value)) return false;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export async function buildApp(options: BuildAppOptions) {
  const { config } = options;
  const store = options.store ?? new InMemoryStore();
  const cvv = options.cvv ?? new InMemoryCvvStore();
  const clock = options.clock ?? systemClock;
  const vault = createVaultProvider(config);
  const keyCheck = await assertCardKeysConfigured(store, vault);
  const sessions = new SessionSigner(
    config.LOCKBOX_SESSION_SECRET ?? randomBytes(32).toString('hex'),
    config.LOCKBOX_SESSION_PREVIOUS_SECRET,
  );
  const revocations = options.revocations ?? new InMemorySessionRevocationStore();

  const app = Fastify({
    logger: buildLoggerOptions(config),
    logController: new RequestLogController(),
    trustProxy: parseTrustProxy(config.LOCKBOX_TRUST_PROXY),
    bodyLimit: 65536,
  }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  if (keyCheck.unparseable > 0) {
    app.log.warn(
      { cards: keyCheck.unparseable },
      'stored card references that do not parse were left out of the key check',
    );
  }

  const audit = new LoggingAuditStore(options.audit ?? new InMemoryAuditStore(), app.log);
  const authFailures = new AuthFailureLimiter(clock);
  const service = new VaultService({
    store,
    vault,
    cvv,
    audit,
    authFailures,
    clock,
    cvvTtlMinutes: config.LOCKBOX_CVV_TTL_MINUTES,
    revealTokenTtlSeconds: config.LOCKBOX_REVEAL_TOKEN_TTL_SECONDS,
    cardLimits: {
      perUser: config.LOCKBOX_MAX_CARDS_PER_USER,
      perTenant: config.LOCKBOX_MAX_CARDS_PER_TENANT,
      rowsPerUser: config.LOCKBOX_MAX_CARD_ROWS_PER_USER,
      rowsPerTenant: config.LOCKBOX_MAX_CARD_ROWS_PER_TENANT,
    },
    revealDailyCap: config.LOCKBOX_REVEAL_DAILY_CAP,
    logger: app.log,
  });

  // Both LOCKBOX_IFRAME_ORIGIN and LOCKBOX_FRAME_ANCESTORS may be comma-separated, so a single
  // shared vault can serve multiple per-product fields origins + embedding apps.
  const splitOrigins = (value: string) =>
    value
      .split(',')
      .map((o) => o.trim())
      .filter((o) => o.length > 0);
  const corsOrigins = config.LOCKBOX_CORS_ORIGINS
    ? splitOrigins(config.LOCKBOX_CORS_ORIGINS)
    : [
        ...splitOrigins(config.LOCKBOX_IFRAME_ORIGIN),
        ...splitOrigins(config.LOCKBOX_FRAME_ANCESTORS),
      ];

  await app.register(helmet);
  await app.register(cors, { origin: corsOrigins, methods: ['GET', 'HEAD', 'POST', 'DELETE'] });
  await app.register(rateLimit, {
    max: 100,
    timeWindow: '1 minute',
    // Resolve credentials after body parsing, immediately before the route handler.
    hook: 'preHandler',
    keyGenerator: (req) => rateLimitKey(req, store, sessions, revocations, clock),
    errorResponseBuilder: () => Errors.rateLimited(),
    redis: options.rateLimitRedis,
    nameSpace: 'lockbox:ratelimit:',
  });

  // Bound work before body parsing and credential lookups. This ceiling allows a shared
  // ingress to serve 60 tenants at the default quota of 100 requests/minute apiece.
  const limitCredentialChecks = app.createRateLimit({
    max: 6_000,
    keyGenerator: (req) => `credential:${req.ip}`,
  });
  const limitPublicRequests = app.createRateLimit({
    max: 100,
    keyGenerator: (req) => `public:${req.ip}`,
  });
  app.addHook('onRequest', async (req, reply) => {
    if (req.routeOptions.config.rateLimit === false) return;
    const earlyLimit = req.routeOptions.config.rateLimitAuth
      ? limitCredentialChecks
      : limitPublicRequests;
    const limit = await earlyLimit(req);
    if (!limit.isAllowed && limit.isExceeded) {
      reply.header('retry-after', limit.ttlInSeconds);
      throw Errors.rateLimited();
    }
  });

  app.addHook('onSend', (_req, reply, payload, done) => {
    reply.header('cache-control', 'no-store');
    done(null, payload);
  });

  // Reveal token errors carry no reason: the service has already recorded those reveals.
  async function recordAuthFailure(req: FastifyRequest, reason: string): Promise<void> {
    const recorded = authFailures.allowRow(req.ip, KNOWN_CREDENTIAL.has(reason));
    req.log.warn(
      { reason, ip: req.ip, requestId: req.id, recorded, unrecorded: authFailures.unrecorded },
      'auth_failed',
    );
    if (!recorded) return;
    const token = presentedBearerToken(req) ?? headerString(req, LockboxHeaders.Session);
    await recordBestEffort(audit, {
      tenantId: null,
      userId: null,
      presentedUserId: null,
      mandateId: null,
      cardId: null,
      event: 'auth_failed',
      outcome: 'failure',
      reason,
      tokenHashPrefix: token ? tokenHashPrefix(hashSecret(token)) : null,
      requesterIp: req.ip,
      requestId: req.id,
      at: clock(),
    });
  }

  app.setErrorHandler(async (err, req, reply) => {
    if (err instanceof AppError) {
      if (err.reason && (err.statusCode === 401 || err.statusCode === 403)) {
        await recordAuthFailure(req, err.reason);
      }
      return reply.code(err.statusCode).send(apiError(err.code, err.message));
    }
    if (hasZodFastifySchemaValidationErrors(err)) {
      return reply.code(400).send(apiError(LockboxErrorCode.ValidationError, 'Invalid request'));
    }
    if (isResponseSerializationError(err)) {
      req.log.error({ err }, 'response_serialization_error');
      return reply.code(500).send(apiError(LockboxErrorCode.Internal, 'Internal server error'));
    }
    req.log.error({ err }, 'unhandled_error');
    return reply.code(500).send(apiError(LockboxErrorCode.Internal, 'Internal server error'));
  });

  const routeDeps = {
    service,
    store,
    sessions,
    revocations,
    audit,
    clock,
    sessionTtlSeconds: config.LOCKBOX_SESSION_TTL_SECONDS,
    tenantTokenizationAttemptsPerMinute: config.LOCKBOX_TENANT_TOKENIZATION_ATTEMPTS_PER_MINUTE,
  };

  await app.register(healthRoutes(vault, store, cvv, clock));
  await app.register(publicV1Routes(routeDeps), { prefix: '/api/v1' });
  await app.register(iframeRoutes(routeDeps));

  await app.ready();
  return { app, store, service, vault, sessions, revocations, audit, authFailures };
}
