import { randomBytes } from 'node:crypto';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import { apiError, LockboxErrorCode, LockboxHeaders } from '@lockbox/types';
import Fastify, { type FastifyRequest } from 'fastify';
import {
  hasZodFastifySchemaValidationErrors,
  isResponseSerializationError,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { type AuditStore, InMemoryAuditStore, LoggingAuditStore } from './audit/store.js';
import { hashSecret } from './auth/keys.js';
import {
  InMemorySessionRevocationStore,
  type SessionRevocationStore,
} from './auth/session-revocation.js';
import { SessionSigner } from './auth/session.js';
import { type Clock, systemClock } from './clock.js';
import type { Config } from './config.js';
import { type CvvStore, InMemoryCvvStore } from './cvv/store.js';
import { AppError } from './errors.js';
import { buildLoggerOptions } from './logging.js';
import { healthRoutes } from './routes/health.js';
import { iframeRoutes } from './routes/iframe.js';
import { publicV2Routes } from './routes/public-v2.js';
import { VaultService } from './service.js';
import { InMemoryStore } from './store/memory.js';
import type { Store } from './store/types.js';
import { createVaultProvider } from './vault/factory.js';

export interface BuildAppOptions {
  config: Config;
  store?: Store;
  cvv?: CvvStore;
  audit?: AuditStore;
  revocations?: SessionRevocationStore;
  clock?: Clock;
}

function header(req: FastifyRequest, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

function rateLimitKey(req: FastifyRequest): string {
  const apiKey = header(req, LockboxHeaders.ApiKey);
  if (apiKey) return `k:${hashSecret(apiKey)}`;
  const session = header(req, LockboxHeaders.Session);
  if (session) return `s:${hashSecret(session)}`;
  // Bearer (reveal) and anonymous traffic: key by client IP. Never key on x-user-id here — it is
  // attacker-controlled on the reveal route, so rotating it would mint unlimited buckets.
  return req.ip;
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
  const sessions = new SessionSigner(
    config.LOCKBOX_SESSION_SECRET ?? randomBytes(32).toString('hex'),
  );
  const revocations = options.revocations ?? new InMemorySessionRevocationStore();

  const app = Fastify({
    logger: buildLoggerOptions(config),
    trustProxy: parseTrustProxy(config.LOCKBOX_TRUST_PROXY),
    bodyLimit: 65536,
  }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  const audit = new LoggingAuditStore(options.audit ?? new InMemoryAuditStore(), app.log);
  const service = new VaultService({
    store,
    vault,
    cvv,
    audit,
    clock,
    cvvTtlMinutes: config.LOCKBOX_CVV_TTL_MINUTES,
    revealTokenTtlSeconds: config.LOCKBOX_REVEAL_TOKEN_TTL_SECONDS,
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
  await app.register(cors, { origin: corsOrigins });
  await app.register(rateLimit, { max: 100, timeWindow: '1 minute', keyGenerator: rateLimitKey });

  app.addHook('onSend', (_req, reply, payload, done) => {
    reply.header('cache-control', 'no-store');
    done(null, payload);
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) {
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
    clock,
    sessionTtlSeconds: config.LOCKBOX_SESSION_TTL_SECONDS,
  };

  await app.register(healthRoutes(vault, store, cvv));
  await app.register(publicV2Routes(routeDeps));
  await app.register(iframeRoutes(routeDeps));

  await app.ready();
  return { app, store, service, vault, sessions, revocations, audit };
}
