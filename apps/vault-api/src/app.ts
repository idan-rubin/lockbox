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
  /** Override stores/clock for tests; defaults to in-memory + system clock. */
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

  await app.register(helmet);
  await app.register(cors, { origin: [config.LOCKBOX_IFRAME_ORIGIN] });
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

  await app.register(healthRoutes(vault));
  await app.register(publicV2Routes({ service, store }));
  await app.register(iframeRoutes({ service, store }));

  await app.ready();
  return { app, store, service, vault };
}
