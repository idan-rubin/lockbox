import {
  paymentMethodsResponseSchema,
  submitCvvRequestSchema,
  submitCvvResponseSchema,
  tokenizeRequestSchema,
  tokenizeResponseSchema,
} from '@lockbox/types';
import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authenticateBrowser, authenticateSession } from '../auth/context.js';
import { Errors } from '../errors.js';
import { requestContext, type RouteDeps } from './deps.js';

const idParams = z.object({ id: z.string().uuid() });
const okResponse = z.object({ status: z.literal('ok') });

/**
 * Hosted-fields endpoints — authorized by a server-minted session token. All but the CVV
 * endpoint also take the secret key.
 */
export function iframeRoutes(deps: RouteDeps): FastifyPluginAsyncZod {
  const browserAuth = (req: FastifyRequest) =>
    authenticateBrowser(req, deps.store, deps.sessions, deps.revocations, deps.clock());

  return (app) => {
    // Authentication is cached by the per-credential limiter.
    const limitTokenizations = app.createRateLimit({
      max: deps.tenantTokenizationAttemptsPerMinute,
      timeWindow: '1 minute',
      keyGenerator: async (req) => `tokenize:${(await browserAuth(req)).tenantId}`,
    });

    app.post(
      '/api/iframe/tokenize',
      {
        config: { rateLimitAuth: 'browser', rateLimit: { max: 20, timeWindow: '1 minute' } },
        schema: { body: tokenizeRequestSchema, response: { 200: tokenizeResponseSchema } },
      },
      async (req, reply) => {
        const limit = await limitTokenizations(req);
        if (!limit.isAllowed && limit.isExceeded) {
          reply.header('retry-after', limit.ttlInSeconds);
          throw Errors.rateLimited();
        }
        const auth = await browserAuth(req);
        return deps.service.tokenizeCard(
          auth.tenantId,
          auth.userId,
          req.body,
          requestContext(req, auth),
        );
      },
    );

    // This one endpoint takes a browser session only, never the secret key.
    app.post(
      '/api/iframe/cvv',
      {
        config: { rateLimitAuth: 'session', rateLimit: { max: 20, timeWindow: '1 minute' } },
        schema: { body: submitCvvRequestSchema, response: { 200: submitCvvResponseSchema } },
      },
      async (req) => {
        const auth = await authenticateSession(
          req,
          deps.store,
          deps.sessions,
          deps.revocations,
          deps.clock(),
        );
        return deps.service.submitCvv(
          auth.tenantId,
          auth.userId,
          req.body.cardId,
          req.body.cvv,
          requestContext(req, auth),
        );
      },
    );

    app.get(
      '/api/iframe/cards',
      {
        config: { rateLimitAuth: 'browser' },
        schema: { response: { 200: paymentMethodsResponseSchema } },
      },
      async (req) => {
        const auth = await browserAuth(req);
        return deps.service.listPaymentMethods(
          auth.tenantId,
          auth.userId,
          requestContext(req, auth),
        );
      },
    );

    app.delete(
      '/api/iframe/cards/:id',
      {
        config: { rateLimitAuth: 'browser' },
        schema: { params: idParams, response: { 200: okResponse } },
      },
      async (req) => {
        const auth = await browserAuth(req);
        await deps.service.deleteCard(
          auth.tenantId,
          auth.userId,
          req.params.id,
          requestContext(req, auth),
        );
        return { status: 'ok' as const };
      },
    );

    app.post(
      '/api/iframe/cards/:id/default',
      {
        config: { rateLimitAuth: 'browser' },
        schema: { params: idParams, response: { 200: okResponse } },
      },
      async (req) => {
        const auth = await browserAuth(req);
        await deps.service.setDefaultCard(
          auth.tenantId,
          auth.userId,
          req.params.id,
          requestContext(req, auth),
        );
        return { status: 'ok' as const };
      },
    );

    return Promise.resolve();
  };
}
