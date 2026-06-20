import { randomBytes } from 'node:crypto';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import { apiError, LockboxErrorCode } from '@lockbox/types';
import Fastify from 'fastify';
import {
  hasZodFastifySchemaValidationErrors,
  isResponseSerializationError,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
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
  clock?: Clock;
}

export async function buildApp(options: BuildAppOptions) {
  const { config } = options;
  const store = options.store ?? new InMemoryStore();
  const cvv = options.cvv ?? new InMemoryCvvStore();
  const clock = options.clock ?? systemClock;
  const vault = createVaultProvider(config);
  // Production and any persistent deployment must supply LOCKBOX_SESSION_SECRET (enforced in
  // loadConfig). For in-memory dev/test we fall back to an ephemeral per-process secret rather
  // than a predictable, identifier-derived value, so tokens can never be forged off a known id.
  const sessions = new SessionSigner(
    config.LOCKBOX_SESSION_SECRET ?? randomBytes(32).toString('hex'),
  );
  const service = new VaultService({
    store,
    vault,
    cvv,
    clock,
    cvvTtlMinutes: config.LOCKBOX_CVV_TTL_MINUTES,
    revealTokenTtlSeconds: config.LOCKBOX_REVEAL_TOKEN_TTL_SECONDS,
  });

  const app = Fastify({ logger: buildLoggerOptions(config) }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // CORS must allow the host app origins (the SDK calls management endpoints from there) and
  // the isolated fields origin (the iframe posts card data).
  const allowedOrigins = [
    config.LOCKBOX_IFRAME_ORIGIN,
    ...config.LOCKBOX_FRAME_ANCESTORS.split(',')
      .map((o) => o.trim())
      .filter((o) => o.length > 0),
  ];

  await app.register(helmet);
  await app.register(cors, { origin: allowedOrigins });
  await app.register(rateLimit, { max: 100, timeWindow: '1 minute' });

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
    clock,
    sessionTtlSeconds: config.LOCKBOX_SESSION_TTL_SECONDS,
  };

  await app.register(healthRoutes(vault, store, cvv));
  await app.register(publicV2Routes(routeDeps));
  await app.register(iframeRoutes(routeDeps));

  await app.ready();
  return { app, store, service, vault, sessions };
}
